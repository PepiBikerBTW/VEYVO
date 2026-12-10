/*
 * VeyvoPlanner - the VEYVO 0.6 plan generator (docs/plan-engine.md §4-§6, §9).
 *
 * Classic UMD script: no DOM, no network, no clock (`today` is always passed in as 'YYYY-MM-DD').
 * Depends on VeyvoFitness (current-fitness maths), VeyvoWorkouts (the Workout model: every session is
 * built with VeyvoWorkouts.build and must pass validate), VeyvoRuns (calendar helpers) and VeyvoI18n
 * (registers the `planner` namespace: session names, phases, reasons, readiness, proposals, race day).
 *
 * What is stored and what is derived (contract §7):
 *   generate()     -> the plan skeleton to store (phases, week kinds, planned km, long-run km, test).
 *   materialize()  -> derived on every render: weekly targets with their reasons, daily sessions as
 *                     valid Workouts, day statuses, today's / the next session, events.
 *   proposals()    -> pace changes always need approval; volume follows actual training automatically,
 *                     but only inside the hard caps; readiness can only soften a session.
 *
 * Hard rules (PARAMS, every number cites its source; contract §5.2 and §14):
 *   - a planned long run is never longer than 1.10 x the longest run of the 30 days before it (after a break
 *     less; in walk to run only continuous running counts);
 *   - weekly target <= 1.10 x what was really run (light week, held week, rebuild after a break: volumeCap);
 *   - after 8+ days without a run the return is scaled by the length of the break (breakLadder);
 *   - key sessions >= 48 h apart, the two longest runs of a week >= 60 h apart (where the days allow it);
 *   - T <= 10 %, I <= min(10 km, 8 %), R <= min(8 km, 5 %) of the week (weeks below 30 km count as 30);
 *   - >= 75 % of the planned week minutes easy;
 *   - a "yes" in the health screening means no all-out session, and no fast one after a serious "yes";
 *   - no test or tune-up that is a jump for the runner, near a race, after a break, or on a red day;
 *   - the goal race is never displaced; a race that cannot be prepared safely is refused (raceUnsafe).
 *
 * Interpretation notes (documented here because the contract leaves them open):
 *   - "last week's actual" skips a recovery / taper / tune-up / race week that was run to 85 % of what it asked:
 *     the week after a recovery week returns to the pre-recovery level instead of growing from the cut. An
 *     unfinished one counts like the same share of the last full week (scenario S1).
 *   - The skeleton grows by 5 % of the starting volume per build week up to 1.35 x the start
 *     (Pfitzinger: +27-40 % over a block), never more than +10 % week on week.
 */
(function (root) {
  'use strict';

  const hasRequire = typeof require === 'function';
  const Runs = root.VeyvoRuns || (hasRequire ? require('./runs-model.js') : null);
  const Workouts = root.VeyvoWorkouts || (hasRequire ? require('./workouts.js') : null);
  const I18n = root.VeyvoI18n || (hasRequire ? require('./i18n.js') : null);
  if (!Runs || !Workouts) throw new Error('VeyvoPlanner needs VeyvoRuns and VeyvoWorkouts: load them first.');
  let fitnessModule = null;
  /** VeyvoFitness, resolved lazily so the load order inside one bundle does not matter. */
  function Fit() {
    if (root.VeyvoFitness) return root.VeyvoFitness;
    if (!fitnessModule && hasRequire) fitnessModule = require('./fitness.js');
    if (!fitnessModule) throw new Error('VeyvoPlanner needs VeyvoFitness: load src/core/fitness.js first.');
    return fitnessModule;
  }

  const B = Workouts.build;
  const isDateKey = Runs.isDateKey;
  // Calendar keys as UTC day numbers, memoized: materialize does thousands of date steps per render
  // (same arithmetic as VeyvoRuns: keys parsed with Date.UTC, never the clock).
  const DAY_MS = 86400000;
  const dayNums = new Map(), dayKeys = new Map();
  function dayNum(key) {
    let n = dayNums.get(key);
    if (n === undefined) {
      if (dayNums.size > 50000) dayNums.clear();
      n = Math.round(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10)) / DAY_MS);
      dayNums.set(key, n);
    }
    return n;
  }
  function keyOf(n) {
    let k = dayKeys.get(n);
    if (k === undefined) {
      if (dayKeys.size > 50000) dayKeys.clear();
      k = new Date(n * DAY_MS).toISOString().slice(0, 10);
      dayKeys.set(n, k);
    }
    return k;
  }
  const addDays = (key, n) => keyOf(dayNum(key) + n);
  const daysBetween = (a, b) => dayNum(b) - dayNum(a);
  const weekdayOf = key => (((dayNum(key) + 3) % 7) + 7) % 7;      // 1970-01-01 was a Thursday; 0 = Monday
  const mondayOf = key => keyOf(dayNum(key) - weekdayOf(key));

  const deepFreeze = o => { Object.values(o).forEach(v => { if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v); }); return Object.freeze(o); };
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round05 = x => Math.round(x * 2) / 2;
  const floor05 = x => Math.floor(x * 2 + 1e-9) / 2;
  const round1 = x => Math.round(x * 10) / 10;
  const round2 = x => Math.round(x * 100) / 100;
  const floor5 = x => Math.floor(x / 5 + 1e-9) * 5;
  /** Distances below 8 km in 0.1 km steps, longer ones in 0.5 km: a 10 % step must not round away. */
  const niceFloor = x => (x >= 8 ? floor05(x) : Math.floor(x * 10 + 1e-9) / 10);
  const sum = list => list.reduce((s, x) => s + x, 0);

  // ---------------------------------------------------------------- versions, goals

  const RULES_VERSION = 1;
  const HOURS_FAMILIES = ['lt5', '5to8', 'gt8'];
  const GOALS = Object.freeze({ '5k': 5000, '10k': 10000, half: 21097.5, marathon: 42195, fitness: null });
  const RACE_GOALS = Object.freeze(['5k', '10k', 'half', 'marathon']);

  // ---------------------------------------------------------------- PARAMS (docs/plan-engine.md §5.2)
  //
  // Evidence: measured | documented | convention | inference | owner. "verify" = default, check against
  // the primary source before presenting it as sourced. Changing a value that changes plans bumps
  // RULES_VERSION.

  const PARAMS = deepFreeze({
    // report §6, convention; half/marathon defaults are range midpoints (D12). Low base (a failed volume
    // gate) ranges include the bridge weeks. walkToRun5k: the NHS 9 weeks are themselves the 5 km
    // preparation, so after them a 5 km plan needs 1-12 more weeks (default 5) - inference.
    planWeeks: {
      '5k': { min: 8, max: 12, def: 10 },
      '10k': { min: 8, max: 12, def: 10 },
      half: { min: 12, max: 16, def: 14, low: { min: 16, max: 22, def: 19 } },
      marathon: { min: 16, max: 20, def: 18, low: { min: 24, max: 26, def: 25 } },
      walkToRun5k: { min: 1, max: 12, def: 5 },
      maxWeeks: 60
    },
    // report §6 (Zlín 4/8/8), inference, verify (D3)
    phaseSplit: { base: 1, build: 2, specific: 2, baseMin: 2 },
    // report §6, Bosquet -41 to -60 %, documented, verify. The last factor is the race week; factors apply
    // to training volume excluding race sessions (R3). Intensity and frequency are kept.
    taper: { '5k': [0.60], '10k': [0.60], half: [0.75, 0.55], marathon: [0.75, 0.55, 0.40] },
    // report §6: 10 km race week keeps 3-4 x 1 km 4-5 days before (convention)
    raceSharpen: { minDaysBefore: 3, tenKDaysBefore: [4, 5] },
    longRun: {
      capMinutes: { '5k': 75, '10k': 105 },                                // report §6, convention, midpoints (D12), verify
      half: { km: 23, noviceKm: 19, minutes: 135 },                        // report §6, convention, verify (R4: novice)
      marathon: { km: 32, minutes: 180, optionalMinutes: 210, timeBasedAboveSeconds: 15300 }, // report §6, verify
      recentFactor: 1.10, recentDays: 30,                                  // Frandsen 2025 (10-30 % band), documented, hard
      growthKm: 1, growthKmLong: 1.5, recoveryFactor: 0.75, minKm: 2,      // skeleton step: +1 km, half / marathon +1.5 km (never over recentFactor)
      // 0.9.1: a small build week shortens an easy long run down to this share of the week before its fast session is cut
      keepQualityShare: 0.38,
      // coaching review: with three running days the long run grows past the longest recent run only while the one easy
      // run of the week keeps this many minutes (5 km and fitness plans). Inference, verify.
      easyMidMinutes: 30,
      // 0.6 review. noHistoryKm: the first long run when nothing was run or declared in 30 days (C1 hole);
      // noLongBeforeRaceDays: no long run in the last days before the goal race, whatever its weekday (M5);
      // raceShareMin / raceShareWarn: the reachable longest run as a share of the race distance below which
      // a plan is refused (raceUnsafe, C5) or comes with a warning (longShort, M11). Inference, verify.
      noHistoryKm: 3, noLongBeforeRaceDays: 6,
      raceShareMin: { '5k': 0.50, '10k': 0.50, half: 0.45, marathon: 0.45 }, raceShareWarn: 0.62,
      // M10: a long run the runner already does every week is kept, up to these minutes (half: also km)
      habitMinutes: 150, habitKm: { half: 28 }
    },
    // 0.6 second review, M11: running days a race needs (one 31 km run a week is not a marathon plan). Convention, verify.
    minDays: { marathon: 3, half: 2 },
    // App stores: 18+. The birth year is optional; a known one under 18 gets no plan.
    age: { min: 18 },
    // M8: growth limits on the work above easy: race-pace work of one session vs the longest one of the last `days`,
    // and the week's hard minutes vs the best of the last `weeks` weeks. Inference (10-40 % steps), verify.
    hardGrowth: { mp: { factor: 1.4, startKm: 8, days: 42 }, hm: { factor: 1.5, startKm: 5, days: 42 }, weeks: 5, factor: 1.4, plusMinutes: 8, startMinutes: 32, startShare: 0.12 },
    // Plans report (Higdon conflict), convention. specific: the long run is the main session of the specific
    // phase, so its share is wider there (M11), and a little wider in the build phase of half and marathon plans. byRuns: 1-3 runs a week (M10; was "absolute caps only").
    longShare: {
      minRuns: 4, share: 0.30, marathon: { share: 0.40, lastWeeks: 12, minWeeklyKm: 30 },
      build: { half: 0.35, marathon: 0.35 }, specific: { '5k': 0.35, '10k': 0.40, half: 0.45, marathon: 0.50, fitness: 0.35 }, byRuns: { 1: 1, 2: 0.65, 3: 0.55 },
      smallKm: 6.5, habitMax: 0.40       // a runner keeps the long-run share already run before the plan, up to this
    },
    // report §8, Frandsen, documented, verify. skeleton: inference (Pfitzinger +27-40 % per block).
    weeklyGrowth: {
      factor: 1.10, novice: { factor: 1.30, weeksBack: 2 }, completedShare: 0.85,
      // 0.6 review C2 (inference, verify): the smallest weekly step (a 10 % step of a small week rounds away);
      // below lightShare of what was asked a week is light: the next one starts at lightFloor x the best of the last
      // levelWeeks comparable weeks (0.9.1; was the level) instead of 1.10 x the light week; from lightShare up the
      // target is held, never above holdMax x the level (mean of the best levelBest of them). After a light week that
      // best week is regained at up to lightRebuild a week, as after a break.
      minStepKm: 0.5, lightShare: 0.65, lightFloor: 0.75, lightFloorStep: 0.15, lightFloorMin: 0.40, lightRebuild: 1.20, holdMax: 1.50, levelWeeks: 6, levelBest: 3,
      skeletonStep: 0.05, peakFactor: 1.35, peakMinKm: { '5k': 10, '10k': 18, half: 25, marathon: 40, fitness: 8 },
      fitnessPeakFactor: 1.35
    },
    // report §8, inference, verify (§7 Q6, Q8). Age ignored (D8). Not inserted during walkToRun (R8).
    recoveryWeek: { every: 4, everyCautious: 3, factor: 0.75 },   // a tune-up week replaces the recovery week next to it (M9)
    // Daniels via report §8, documented, verify; weeks below 30 km computed as 30 km (D4). HM / MP / sub-
    // threshold work: race-pace and singles sessions run below T, so the T cap does not apply; their own
    // share caps are an inference (verify).
    // progress (coaching review): with paces from a score, the weeks below 30 km count as 30 km in the first
    // build week and stepKm more per build week of the build and specific phases, up to maxWeekKm (D4: the I / T work of a
    // small week grows from 2.4 / 3 km to 3.2 / 4 km over the plan instead of staying flat). Inference, verify.
    qualityCap: { T: 0.10, I: { km: 10, share: 0.08 }, R: { km: 8, share: 0.05 }, minWeekKm: 30, HM: 0.20, MP: 0.25, sub: 0.20, progress: { stepKm: 2.5, maxWeekKm: 40 } },
    // three key days a week (two fast ones and a long run with race pace) only while at most 20 % of the week is hard
    keyDays: { marathon: { max: 2, hardShare: 0.20 } },
    easyShareMin: 0.75,                                                   // report §8, Haugen, documented, hard
    // report §8, Pfitzinger 60-72 h, documented; specific-phase 72 h is a soft preference (R10)
    spacing: { keyMinDays: 2, specificPreferredDays: 3, longestTwoMinHours: 60, longMinutes: 45 },
    // report §6, convention / owner (D2): index = runner days per week
    qualityByDays: [0, 0, 1, 1, 2, 2, 2, 2], qualityMax: 3,
    // report §6, Pfitzinger, sirpoc84, documented, verify
    hoursFamily: {
      lt5: { hours: 5, quality: 2 },
      '5to8': { hours: 8.5, singles: { 4: 2, 5: 3 } },
      gt8: { hours: 14, mediumLongMinutes: 105, mediumLongMinWeekKm: 50 }
    },
    // report §6, convention, midpoints (D12)
    // Limits of every tune-up (0.6 review M8) are in tuneUpLimits: the session is at most maxVsLongest x the
    // longest run of 30 days (else a shorter race, else none), and easy running follows for easyDaysAfter days.
    tuneUp: { '10k': { meters: 5000, weeksBefore: 4 }, half: { meters: 10000, weeksBefore: 5 }, marathon: { meters: 21097.5, weeksBefore: 6 } },
    tuneUpLimits: { maxVsLongest: 1.20, easyDaysAfter: { 5000: 5, 10000: 6, 21097.5: 10 } },
    // report §10, Nuuttila 2022, inference, verify (D6); thresholds of the signals: VeyvoFitness.SIGNALS
    // pain on a run (level >= painRed, unknown level, or a run stopped with pain) in the last painDays days is red,
    // milder pain, and illness or pain in the check-in of the last recentLogDays days, yellow (0.6 review C4, report §8)
    readiness: { recoveryYellowMax: 2, fatigueRed: 8, sorenessRed: 7, shortenFactor: 2 / 3, redEasyMinutes: 30, painRed: 4, painDays: 3, recentLogDays: 3, signals: 'VeyvoFitness.SIGNALS' },
    // report §9, Stryd "15-28 restart Aerobic", documented, verify (D9)
    // 0.6 review C1 / M3: the return depends on the length of the break. factor: share of the pre-break level
    // in the return week; noQualityDays / oneQualityDays: days after the return without quality / with at most
    // one quality session a week; noAllOutDays: no tune-up or test; retestAfterDays: the check-up test;
    // longFactor: first long run vs the longest one before the break (at most longMaxMinutes); rebuild: weekly growth until
    // rebuildTo x the pre-break level is reached, for rebuildWeeks weeks at most (then 1.10). Inference (Daniels' return tables, Stryd), verify.
    breakLadder: {
      continueMaxDays: 7, repeatMaxDays: 14, repeatFactor: 0.75, lookbackDays: 7, rebuildTo: 0.90, rebuildWeeks: 4, levelWeeks: 4,
      steps: [
        { maxDays: 14, ladder: 'repeatWeek', factor: 0.75, longFactor: 0.75, noQualityDays: 3, oneQualityDays: 7, noAllOutDays: 10, retestAfterDays: null, rebuild: 1.20 },
        { maxDays: 28, ladder: 'restartBase', factor: 0.60, longFactor: 0.50, longMaxMinutes: 75, noQualityDays: 7, oneQualityDays: 14, noAllOutDays: 10, noTuneUpDays: 28, retestAfterDays: 10, rebuild: 1.20 },
        { maxDays: 56, ladder: 'restartBase', factor: 0.40, longFactor: 0.35, longMaxMinutes: 60, noQualityDays: 14, oneQualityDays: 28, noAllOutDays: 21, noTuneUpDays: 42, retestAfterDays: 21, rebuild: 1.20 },
        { maxDays: 100000, ladder: 'restartBase', factor: 0.30, longFactor: 0.25, longMaxMinutes: 45, noQualityDays: 21, oneQualityDays: 35, noAllOutDays: 35, noTuneUpDays: 56, retestAfterDays: 35, rebuild: 1.15 }
      ],
      planLookbackDays: 35, planLookbackLongDays: 60, openMaxDays: 120,   // B1: breaks before the plan start still count (by their return date)
      // a beginner does 20+ continuous minutes only after walkRuns runs in walkRunDays days: else lighter steps again
      walkRuns: 8, walkRunDays: 35, walkContinuousSeconds: 1200,
      walkBackDays: 7        // walk-to-run: one NHS week back per started 7 days over the first 7 (C6)
    },
    // report §9, Daniels VDOT O2 (named "skóre kondice"), documented, verify (D6)
    trendUp: { minDaysSinceChange: 28, holdDays: 21, sessions: 5, maxEffort: 7, step: 1, cooldownDays: 28 },
    // report §9, Montero & Lundby, documented, verify (D6)
    doseIncrease: { minWeeks: 6, attendance: 0.80, noiseSd: 2, volumeStep: 0.10, extraRuns: 1, cooldownDays: 42, notBeforeRaceDays: 35 },
    missed: { realignStreak: 4 },                                          // report §9, convention ("more than 3")
    // report §7, convention (D12): "Rozklus 10 min · běžecká abeceda · 4 rovinky", cool-down 10 min (5-10)
    // Extra easy volume of a quality day goes into a longer warm-up jog (up to 20 min, Czech plans use
    // "rozklus 15-20 min") and cool-down (up to 15 min): inference.
    warmup: { jogSeconds: 600, drillsSeconds: 300, strides: 4, strideSeconds: 20, strideJogSeconds: 40, cooldownSeconds: 600, maxWarmupExtSeconds: 600, maxCooldownExtSeconds: 300 },
    // report §7 library, convention
    sessions: {
      // second review: no 2 km filler runs (fewer, sensible runs instead); easyMaxHabitMinutes: a runner who already runs
      // longer easy runs keeps them (M10); qualityMaxKm / minWorkMinutes: weekday session cap (M8), no token fast sessions
      easyMinKm: 3, easyMinMinutes: 18, easyMinWeekKm: 12, easyMaxMinutes: 70, easyMaxHabitMinutes: 95, qualityMaxKm: 22, minWorkMinutes: 5, recoveryMinutes: [20, 40], strides: { reps: [4, 6], seconds: 20, jogSeconds: 75 },
      hillSprints: { reps: [6, 8], seconds: 10, walkSeconds: 90 }, mediumLongMinutes: 105, pyramidMinWeekKm: 45
    },
    // spec §1.6, convention (D12): rolling 4-week blocks, 3 stored, re-test every 6 weeks
    fitness: { blockWeeks: 4, buildWeeks: 3, storedBlocks: 3, retestEveryWeeks: 6, predictMeters: [5000, 10000] },
    // spec §1.6, inference (D10)
    test: { minDaysAhead: 1, windowDays: 14, gapAfterHardDays: 2, hardEffort: 8, maxDaysBeforeStart: 7, timeTrialMeters: 5000, talkTestSeconds: 1200,
      // 0.6 review: never all-out farther than the longest recent run, the whole session at most maxVsLongest x it and
      // maxWeekShare of the week (M1); not within raceGapDays (retestGapDays for re-tests) before a race or tune-up,
      // nor afterRaceGapDays after one (C7, M2); a missed test is re-booked maxReschedules times, then the plan goes on by feel.
      maxVsLongest: 1.30, maxWeekShare: 0.6, raceGapDays: 10, retestGapDays: 14, afterRaceGapDays: 10, maxReschedules: 2, rescheduleGapDays: [2, 5],
      earlyDays: 14, talkTestMinSeconds: 900,
      // B3: at most one all-out effort in allOutGapDays; a run on a test day waits that long for the runner's answer
      allOutGapDays: 14, confirmDays: 14, searchDays: 49 },
    // Canova via Davis, inference, verify (D11)
    paceWidth: { single: 1.02, marathon: 1.01, marathonFloat: 0.89 },
    // spec §5 S10, convention, verify
    postRace: { easyDays: 10, firstQualityDays: { '5k': 5, '10k': 7, half: 10, marathon: 21 }, easyMinutes: 30 },
    // M2 (0.6 second review): reverse taper after a race, by its distance (report §11, convention; the app's own race texts).
    // noQuality / noAllOut: days; weekly: share of the pre-race level in the weeks after it; caps: [last day, longest
    // minutes] of one run (0 = rest). unusual*: an unlogged race - a run of marathon length, or far longer than any before.
    raceRecovery: {
      steps: [
        { minKm: 35, noQuality: 21, noAllOut: 28, weekly: [0.25, 0.45, 0.70, 0.85], caps: [[2, 0], [7, 40], [14, 60], [21, 90]] },
        { minKm: 18, noQuality: 10, noAllOut: 14, weekly: [0.75, 0.90], caps: [[1, 0], [4, 45], [6, 60], [8, 100]] },
        { minKm: 8, noQuality: 6, noAllOut: 10, weekly: [0.90], caps: [[2, 45]] },
        { minKm: 0, noQuality: 3, noAllOut: 10, weekly: [], caps: [[1, 45]] }
      ],
      unusualFactor: 1.5, unusualKm: 15, unusualMinutes: 90, unusualDays: 42, marathonKm: [41.5, 45], lookbackDays: 35
    },
    // M1: the return after illness and pain. ill day = rest; afterwards easy running for as many days as the illness
    // took (min..max), no all-out effort for twice as long. Pain of painRed or more stays red until a pain-free run or the
    // runner's confirmation, then `freeRuns` pain-free runs (severe: severeFreeRuns) of at most returnMinutes; stop: that
    // many painful runs within stopDays (or check-ins, or severe ones) end training until it is cleared. Inference (report §8), verify.
    health: {
      illGapDays: 3, illMinDays: 3, illMaxDays: 14, illMinutes: 40, illFirstMinutes: 30, illFirstDays: 2, illAllOutMin: 7, illAllOutMax: 21,
      severePain: 7, restDays: 3, relapseDays: 7, easeDays: 10, freeRuns: 2, severeFreeRuns: 3, returnMinutes: 45, redDays: 28, stopRuns: 3, stopSevere: 2, stopLogs: 5, stopDays: 21, unknownClearDays: 7, projectDays: 6,
      doctorFactor: 0.75, doctorMinutes: 180, doctorLongMinutes: 60, feverDelayDays: 8
    },
    // B4: what was really run. weekSlack / weekSlackKm: over the target by this much the rest of the week is trimmed;
    // longSimilar / longDays: a long run of similar length in the last days makes the next one an easy run.
    actual: { weekSlack: 1.10, weekSlackKm: 1.5, longSimilar: 0.8, longDays: 2, longEasyMinutes: 40, linkDays: 7 },
    // owner (D7): 7 questions, any "yes" -> no all-out session; valid 12 months
    // 0.6 review M6: what a "yes" still allows. easyOnly: easy running only; any other "yes", and unanswered or
    // expired questions: no interval, repetition, hill or sprint work (controlled threshold / race-pace work stays).
    screening: {
      version: 1, validMonths: 12, questions: 7,
      ids: ['heart', 'chestPain', 'faintDizzy', 'boneJoint', 'doctorLimit', 'pregnancy', 'recentIllness'],
      easyOnly: ['heart', 'chestPain', 'faintDizzy', 'doctorLimit', 'pregnancy', 'recentIllness'],
      moderateTypes: ['tempo', 'cruise', 'subThreshold', 'halfPace', 'marathonPace']
    },
    // 0.9 (owner): the plan follows how hard the runs really were (effort 1-10, heart rate, feel). runStrain: 'veryHard'
    // at expected RPE + veryHardOver, or veryHardEffort on an easy / long run, or the average heart rate over the easy cap
    // by hrVeryHardOver; 'hard' at + hardOver (or + hrHardOver bpm, "harder", stopped, pain); 'light' at most - lightUnder
    // or "easier"; 'easy' at most + easyOver (or heart rate at the cap or under it). Races and tests (RPE >= ignoreFromRpe) say nothing. Inference (RPE
    // monitoring, Foster; heart rate drift), verify.
    strain: { lightUnder: 1, hardOver: 3, veryHardOver: 4, veryHardEffort: 9, easyOver: 1, hrHardOver: 5, hrVeryHardOver: 12, hrFromRpe: 4, ignoreFromRpe: 9,
      // the week after: 'hard' holds the volume (no growth), 'veryHard' takes holdFactor x it; a week of easy runs over
      // what was asked (or light runs of all of it) lifts the plan up to the growth cap (1.10 x what was really run),
      // never over maxLift x the stored volume
      // floorShare (0.9.1): an eased or held week never goes under this share of the plan's weekly km
      veryHardRuns: 2, holdFactor: 0.90, readinessDays: 2, maxLift: 2, floorShare: 0.70 },
    // 0.9 (owner): a short log still shows what the runner does. An easy run of the last `days` days shows what one run
    // can hold: the week counts at least that run x (1 + perDay x the other running days) (at most maxDays days).
    // Inference (a runner who runs 8 km at ease can run 8 km again), verify.
    fromRuns: { days: 14, perDay: 0.6, maxDays: 5, maxEffort: 6, longShare: 0.35, longShareFew: 0.5 },
    // 0.9.1: a plan made from fewer km than the runs logged after it show starts its coming weeks again from them (rebaseFromRuns)
    // (revertShare: a run made shorter than this share of what it was takes the lift back; longShareMax: a scaled long run
    // stays under this share of its week; dismissDays: after an Undo of the lift, no new one for this long)
    rebase: { minFactor: 1.15, minStepKm: 1, minWeeksLeft: 3, maxRatio: 6, revertShare: 0.9, longShareMax: 0.5, dismissDays: 14, maxRuns: 30 },
    // estimates for sessions without paces (effort-based plans), inference: fractions of the easy pace. capacity: the pace the
    // skeleton counts what the running days hold with when nothing shows the runner's pace (coaching review)
    effortPace: { fallback: 420, beginner: 480, walk: 660, capacity: 360, T: 0.86, I: 0.80, R: 0.76, tenK: 0.85, HM: 0.89, MP: 0.94 }
  });

  // NHS Couch to 5K, transcribed 2026-11-29 (contract §9). Each run: { uniform: [run, walk, reps],
  // final } | { seq: [[kind, seconds]...] } | { continuous: seconds }. Every run gets a 5 min walk on
  // both ends (warm-up / cool-down). Re-check against the NHS page before release.
  const WALK_TO_RUN = deepFreeze([
    [{ uniform: [60, 90, 7], final: 60 }],
    [{ uniform: [90, 120, 5], final: 90 }],
    [{ seq: [['r', 90], ['w', 90], ['r', 180], ['w', 180], ['r', 90], ['w', 90], ['r', 180]] }],
    [{ seq: [['r', 180], ['w', 90], ['r', 300], ['w', 150], ['r', 180], ['w', 90], ['r', 300]] }],
    [{ seq: [['r', 300], ['w', 180], ['r', 300], ['w', 180], ['r', 300]] }, { seq: [['r', 480], ['w', 300], ['r', 480]] }, { continuous: 1200 }],
    [{ seq: [['r', 300], ['w', 180], ['r', 480], ['w', 180], ['r', 300]] }, { seq: [['r', 600], ['w', 180], ['r', 600]] }, { continuous: 1500 }],
    [{ continuous: 1500 }],
    [{ continuous: 1680 }],
    [{ continuous: 1800 }]
  ]);
  const WALK_TO_RUN_WEEKS = WALK_TO_RUN.length;
  const WALK_TO_RUN_STEPS = WALK_TO_RUN_WEEKS * 3;      // 27 sessions, in order
  const WALK_GRADUATED = WALK_TO_RUN_STEPS - 1;         // graduated once two of the three 30 min runs are done
  const BRIDGE_WEEKS = 8;                               // §5.3 (R11)
  const WALK_SECONDS = 300;

  // ---------------------------------------------------------------- session catalogue (§6)

  const SESSION_TYPES = deepFreeze({
    easy: { runType: 'easy', key: false, family: 'easy', rpe: 3 },
    recovery: { runType: 'easy', key: false, family: 'easy', rpe: 2 },
    runWalk: { runType: 'easy', key: false, family: 'easy', rpe: 3 },
    long: { runType: 'long', key: false, family: 'long', rpe: 4 },
    longFastFinish: { runType: 'long', key: true, family: 'long', rpe: 6 },
    longMp: { runType: 'long', key: true, family: 'long', rpe: 6 },
    mediumLong: { runType: 'long', key: false, family: 'long', rpe: 4 },
    hillSprints: { runType: 'easy', key: false, family: 'easy', rpe: 4 },
    hills: { runType: 'intervals', key: true, family: 'quality', rpe: 7 },
    fartlek: { runType: 'tempo', key: true, family: 'quality', rpe: 6 },
    tempo: { runType: 'tempo', key: true, family: 'quality', rpe: 7 },
    subThreshold: { runType: 'tempo', key: true, family: 'quality', rpe: 6 },
    cruise: { runType: 'tempo', key: true, family: 'quality', rpe: 7 },
    intervals: { runType: 'intervals', key: true, family: 'quality', rpe: 8 },
    reps: { runType: 'intervals', key: true, family: 'quality', rpe: 8 },
    tenKPace: { runType: 'intervals', key: true, family: 'quality', rpe: 8 },
    halfPace: { runType: 'tempo', key: true, family: 'quality', rpe: 7 },
    marathonPace: { runType: 'tempo', key: true, family: 'quality', rpe: 6 },
    pyramid: { runType: 'tempo', key: true, family: 'quality', rpe: 7 },
    timeTrial: { runType: 'test5k', key: true, family: 'test', rpe: 10, allOut: true },
    talkTest: { runType: 'easy', key: true, family: 'test', rpe: 3 },
    tuneUp: { runType: 'race', key: true, family: 'race', rpe: 9, allOut: true },
    race: { runType: 'race', key: true, family: 'race', rpe: 10 }
  });
  const BEGINNER_TYPES = Object.freeze(['runWalk', 'easy', 'recovery', 'long', 'hillSprints', 'talkTest', 'timeTrial', 'race']);
  const BOOKED_KEY_TEMPLATES = Object.freeze(['intervals400', 'intervals1k', 'threshold', 'test5k']);

  // Quality menu per goal and phase: [q1 options, q2 options]; the option rotates week by week.
  const MENU = deepFreeze({
    '5k': { base: [['hills', 'fartlek'], ['reps']], build: [['intervals'], ['reps', 'tempo']], specific: [['intervals'], ['reps', 'tempo']], taper: [['intervals'], ['reps']] },
    '10k': { base: [['fartlek', 'hills'], ['tempo']], build: [['cruise', 'tempo'], ['intervals']], specific: [['tenKPace'], ['tempo', 'intervals']], taper: [['tenKPace'], ['intervals']] },
    half: { base: [['fartlek', 'hills'], ['tempo']], build: [['cruise', 'tempo'], ['intervals', 'subThreshold']], specific: [['halfPace'], ['tempo', 'cruise']], taper: [['halfPace'], ['tempo']] },
    marathon: { base: [['fartlek', 'hills'], ['tempo']], build: [['tempo', 'cruise'], ['subThreshold', 'intervals']], specific: [['marathonPace'], ['tempo', 'pyramid']], taper: [['marathonPace'], ['tempo']] },
    // fitness (0.9.1, owner): every other build week is a VO2max interval session
    fitness: { base: [['fartlek', 'hills'], ['tempo']], build: [['intervals', 'cruise', 'intervals', 'tenKPace'], ['tempo', 'hills']], specific: [['tenKPace'], ['tempo']], taper: [['tempo'], ['hills']] }
  });
  // coaching review: the menu of a week with a single fast day (three running days), where the q2 options never run.
  // A 5 km plan alternates VO2max with threshold work in the build phase and keeps VO2max work first in the specific phase.
  const MENU_SINGLE = deepFreeze({
    '5k': { build: ['intervals', 'cruise'], specific: ['intervals', 'intervals', 'cruise'] }
  });
  // the fast sessions whose main set grows with the plan-wide progression index (coaching review); others use the phase's
  const PQ_TYPES = Object.freeze(['intervals', 'cruise', 'tempo']);
  // fast sessions that can take the compact warm-up (warmupBlock + cooldownStep with p.compact)
  const COMPACT_TYPES = Object.freeze(['hills', 'fartlek', 'tempo', 'subThreshold', 'cruise', 'intervals', 'reps', 'tenKPace', 'halfPace', 'marathonPace']);
  const SHARPEN = deepFreeze({
    '5k': { type: 'intervals', params: { reps: 3, m: 1000 } },
    '10k': { type: 'tenKPace', params: { reps: 3, km: 1 } },
    half: { type: 'halfPace', params: { reps: 3, km: 1 } },
    marathon: { type: 'marathonPace', params: { reps: 2, km: 3 } }
  });

  // ---------------------------------------------------------------- texts (namespace `planner`)

  const MESSAGES = {
    cs: {
      session: {
        easy: { name: 'Lehký běh {km} km', purpose: 'Základ vytrvalosti. Tak lehce, aby šlo mluvit v celých větách.' },
        recovery: { name: 'Regenerační běh {min} min', purpose: 'Velmi lehce, den po náročném tréninku. Pomaleji je lépe.' },
        runWalk: { name: 'Běh s chůzí {reps}× {run} / {walk}', nameContinuous: 'Souvislý běh {min} min', purpose: 'Střídání běhu a chůze podle plánu Od chůze k běhu. Běž tak, aby šlo mluvit.' },
        long: { name: 'Dlouhý běh {km} km', nameTime: 'Dlouhý běh {duration}', purpose: 'Klidný dlouhý běh, raději pomaleji než rychleji.' },
        longFastFinish: { name: 'Dlouhý běh {km} km se zrychleným závěrem', purpose: 'Většinu lehce, posledních {finish} km v tempu půlmaratonu.' },
        longMp: { name: 'Dlouhý běh {km} km s maratonským tempem', purpose: 'Lehký dlouhý běh s úseky v maratonském tempu.' },
        mediumLong: { name: 'Středně dlouhý běh {min} min', purpose: 'Lehce, aspoň 60 hodin před dlouhým během.' },
        hillSprints: { name: 'Lehký běh {km} km + sprinty do kopce', purpose: 'Po lehkém běhu krátké rychlé úseky do kopce, dolů vždy chůzí.' },
        hills: { name: 'Kopce {reps}× {m} m', purpose: 'Úseky do kopce v úsilí jako na 5 km, dolů chůzí.' },
        fartlek: { name: 'Fartlek {min} min', purpose: 'Souvislý běh se změnami tempa, meziklus dvakrát delší než rychlá část.' },
        tempo: { name: 'Tempový běh {min} min', purpose: 'Souvisle v prahovém tempu (dá se držet asi hodinu), „příjemně ztěžka“.' },
        subThreshold: { name: 'Úseky pod prahem {reps}× {km} km', purpose: 'Úseky o kousek volněji než prahové tempo (tempo, které se dá držet asi hodinu), s krátkou pauzou.' },
        cruise: { name: 'Prahové úseky {reps}× {km} km', purpose: 'Úseky v prahovém tempu s krátkým meziklusem.' },
        intervals: { name: 'Intervaly {reps}× {m} m', purpose: 'Úseky v tempu na 3–5 km, mezi nimi klus.' },
        reps: { name: 'Krátké úseky {reps}× {m} m', purpose: 'Krátké rychlé úseky s dlouhým odpočinkem, uvolněně.' },
        tenKPace: { name: 'Úseky {reps}× {km} km v tempu na 10 km', purpose: 'Úseky v závodním tempu na 10 km.' },
        halfPace: { name: 'Úseky {reps}× {km} km v tempu půlmaratonu', nameContinuous: 'Souvislý běh {km} km v tempu půlmaratonu', purpose: 'Specifická práce v tempu půlmaratonu.' },
        marathonPace: { name: 'Úseky {reps}× {km} km v maratonském tempu', purpose: 'Úseky v maratonském tempu, mezi nimi volnější kilometr.' },
        pyramid: { name: 'Pyramida {km} km', purpose: 'Střídání temp: lehce, maraton, půlmaraton a 10 km.' },
        timeTrial: { name: 'Kontrolní test 5 km', purpose: 'Rozklus, 5 km naplno, výklus. Podle výsledku se přepočítají tempa.' },
        talkTest: { name: 'Test 20 min konverzačně', purpose: '20 minut tak, aby šlo mluvit. Chůze je v pořádku.' },
        tuneUp: { name: 'Přípravný závod {distance}', purpose: 'Přípravný závod místo dlouhého běhu. Ověří tempo a závodní rutinu.' },
        race: { name: 'Závod {distance}', purpose: 'Tvůj cílový závod.' }
      },
      step: {
        warmup: 'Rozklus', drills: 'Běžecká cvičení', stride: 'Rovinka', jog: 'Meziklus', walk: 'Chůze', cooldown: 'Výklus',
        allOut: 'Naplno', rest: 'Pauza', conversational: 'Konverzačně', run: 'Běh', hillSprint: 'Sprint do kopce',
        hill: 'Do kopce', fast: 'Svižně', race: 'Závod', easy: 'Lehce', marathon: 'Maratonské tempo',
        half: 'Tempo půlmaratonu', tenK: 'Tempo na 10 km', float: 'Volněji', threshold: 'Práh', interval: 'Úsek'
      },
      desc: {
        pace: 'Tempo {fast}–{slow} /km.', hrCap: 'Tep do {bpm}.', effort: 'Podle pocitu.', talk: 'Tak lehce, aby šlo mluvit.',
        warmup: 'Rozklus {min} min · běžecká cvičení · {strides} rovinky.', cooldown: 'Výklus {min} min.',
        warmupShort: 'Rozklus {min} min · {strides} rovinky.', cooldownShort: 'Výklus {min} min.',
        strides: { one: 'Na konci {n} rovinka.', few: 'Na konci {n} rovinky.', many: 'Na konci {n} rovinky.', other: 'Na konci {n} rovinek.' },
        stopRule: 'Když úseky zpomalují, ukonči hlavní část a doběhni lehce.'
      },
      count: {
        strides: { one: '{n} rovinka', few: '{n} rovinky', many: '{n} rovinky', other: '{n} rovinek' },
        weeks: { one: '{n} týden', few: '{n} týdny', many: '{n} týdne', other: '{n} týdnů' }
      },
      phase: {
        base: 'Základní příprava', build: 'Tempová příprava', specific: 'Specifická příprava', taper: 'Ladění formy',
        race: 'Závodní týden', walkToRun: 'Od chůze k běhu', bridge: 'Příprava na plán'
      },
      kind: { build: 'Tréninkový týden', recovery: 'Odlehčovací týden', taper: 'Ladění formy', race: 'Závodní týden', test: 'Testovací týden' },
      zone: { z1: 'Regenerace', z2: 'Základní vytrvalost', z3: 'Tempo', z4: 'Práh', z5: 'Intervaly' },
      reason: {
        volumeFollows: 'Cíl {target} km: k naposledy odběhaným {done} km přidáváme nejvýš desetinu.',
        fitsDays: 'Cíl {target} km: víc se do těchto běžeckých dnů bezpečně nevejde.',
        volumeHold: 'Cíl {target} km zůstává stejný: minule odběháno {done} km z {asked} km.',
        effortLift: 'Cíl {target} km: minulý týden {done} km a lehce, proto přidáváme.',
        effortHold: 'Cíl {target} km bez přidání: běhy minulý týden byly těžší, než měly být (úsilí nebo tep).',
        effortEase: 'Cíl {target} km, o kus méně: běhy minulý týden byly na tebe moc těžké (úsilí nebo tep).',
        lightWeek: 'Cíl {target} km: poslední týden byl lehčí ({done} km), vracíme se postupně.',
        rebuild: 'Cíl {target} km: po pauze přidáváme postupně, minule {done} km.',
        novice: 'Cíl {target} km: na začátku přidáváme nejvýš 30 % za dva týdny ({done} km).',
        longCap: 'Dlouhý běh nejvýš {km} km (1,1× nejdelší běh za 30 dní).',
        longAbsCap: 'Dlouhý běh nejvýš {km} km: strop pro tuto vzdálenost.',
        afterBreakLong: 'Dlouhý běh nejvýš {km} km: po pauze ho prodlužujeme postupně.',
        longShare: 'Dlouhý běh nejvýš {km} km, aby nepřesáhl {share} % týdne.',
        recoveryWeek: 'Odlehčovací týden: asi o čtvrtinu méně kilometrů, aby tělo stihlo regenerovat.',
        taper: 'Ladění formy: asi {pct} % vrcholového objemu.',
        raceWeek: 'Závodní týden: asi {pct} % vrcholového objemu, závod se nepočítá.',
        tuneUp: 'Přípravný závod místo dlouhého běhu.',
        repeatWeek: { one: 'Po {n} dni pauzy se vracíme na asi tři čtvrtiny dřívějšího objemu.', few: 'Po {n} dnech pauzy se vracíme na asi tři čtvrtiny dřívějšího objemu.', many: 'Po {n} dne pauzy se vracíme na asi tři čtvrtiny dřívějšího objemu.', other: 'Po {n} dnech pauzy se vracíme na asi tři čtvrtiny dřívějšího objemu.' },
        restartBase: { one: 'Po {n} dni pauzy začínáme znovu zlehka, na asi {pct} % dřívějšího objemu a bez rychlých tréninků.', few: 'Po {n} dnech pauzy začínáme znovu zlehka, na asi {pct} % dřívějšího objemu a bez rychlých tréninků.', many: 'Po {n} dne pauzy začínáme znovu zlehka, na asi {pct} % dřívějšího objemu a bez rychlých tréninků.', other: 'Po {n} dnech pauzy začínáme znovu zlehka, na asi {pct} % dřívějšího objemu a bez rychlých tréninků.' },
        retest: 'Kontrolní test po pauze: tempa se podle něj upraví.',
        retestDue: 'Kontrolní test po šesti týdnech.',
        retestChosen: 'Kontrolní test v den, který je v plánu vybraný.',
        beforeTest: 'Lehký běh: dva dny před testem 5 km bez náročného tréninku.',
        recentLong: 'Lehký běh místo dlouhého: podobně dlouhý běh byl v posledních dvou dnech.',
        weekDone: 'Týdenní objem je splněný, zbytek týdne je kratší.',
        afterRaceWeek: 'Cíl {target} km: po závodě se objem vrací postupně.',
        afterRaceRest: 'Po závodě volno, tělo se dává dohromady.',
        afterIllness: 'Po nemoci jen lehce, krátce a bez rychlých tréninků.',
        illRest: 'Při nemoci volno. Trénink nedoháníme.',
        painRest: 'Volno: po silné bolesti nebo běhu ukončeném pro bolest tři dny bez běhu.',
        testMissed: 'Test v plánu byl, ale žádný běh z toho dne tu zatím není.',
        weekLimited: 'Cíl {target} km: volno a kratší běhy po nemoci, bolesti nebo závodě týden zkrátily.',
        lowFrequency: 'Lehčí krok: na 20 minut souvisle je potřeba běhat častěji, aspoň dvakrát týdně.',
        painStop: 'Volno: bolest se vrací. Než se znovu rozběhneš, nech ji prohlédnout.',
        healthCap: 'Cíl {target} km: kvůli odpovědím na zdravotní otázky menší objem a bez přidávání.',
        hardGrowth: 'Méně rychlé práce: náročné minuty v týdnu přidáváme postupně.',
        raceTough: 'Nejdelší nedávný běh má {km} km: počítej s náročným závěrem závodu.',
        keySpacing: 'Lehký běh místo rychlého tréninku: mezi náročnými tréninky je potřeba aspoň 48 hodin.',
        screeningNotCleared: 'Bez výkonu naplno. Než začneš s maximálním výkonem, poraď se s lékařem.',
        addThirdDay: 'Zkus přidat třetí běžecký den, plán bude vyváženější.',
        qualityReduced: 'Méně rychlých tréninků: v těchto dnech nejde zajistit 48 hodin odstup.',
        easyShare: 'Kratší hlavní část: aspoň 75 % času má být lehce.',
        testRescheduled: 'Test přesunut na nejbližší vhodný den.',
        testPostponed: 'Test odložen: dnes to podle kontroly připravenosti není dobrý nápad.',
        testTooLong: 'Místo testu naplno jen konverzační test: 5 km naplno je proti tvým nedávným běhům moc.',
        tuneUpTooLong: 'Přípravný závod vynechán: je proti tvým nedávným běhům moc dlouhý.',
        tuneUpPostponed: 'Přípravný závod dnes vynechán: podle kontroly připravenosti jen lehce nebo volno.',
        tuneUpShorter: 'Kratší přípravný závod, aby nebyl o moc delší než tvé nedávné běhy.',
        afterRace: 'Lehký běh: po závodě je pár dní bez rychlých tréninků.',
        afterBreak: 'Lehký běh: po pauze zatím bez rychlých tréninků.',
        recentPain: 'Lehký běh: v posledních dnech se ozvala bolest.',
        beforeRace: 'Lehký běh: poslední dny před závodem bez náročného tréninku.',
        intensityLimited: 'Bez rychlých tréninků kvůli odpovědím na zdravotní otázky.',
        raceRed: 'Podle kontroly připravenosti dnes závodit není rozumné. Zvaž, jestli na start jít, a poraď se s lékařem.',
        raceNotReady: 'Na tuhle vzdálenost zatím příprava nestačí. Zvaž kratší závod nebo pozdější termín.',
        moveRefused: 'Přesun nešel použít: na tom dni je závod nebo test, nebo je moc blízko závodu.',
        notCompleted: 'Opakujeme krok, který se ještě nepovedlo dokončit.',
        stepBack: 'Po pauze se vracíme o kousek zpět, aby návrat byl bezpečný.',
        booked: 'Na tento den je naplánovaný trénink z knihovny.',
        displaced: 'Na tento den je přesunutý jiný trénink.',
        moved: 'Trénink přesunut na {date}.',
        skipped: 'Trénink vynechán. Nedoháníme ho.',
        rest: 'Volno místo tréninku.',
        override: 'Upraveno podle tvé volby.',
        postRace: { one: 'Po závodě jen lehce, první rychlý trénink nejdřív za {n} den.', few: 'Po závodě jen lehce, první rychlý trénink nejdřív za {n} dny.', many: 'Po závodě jen lehce, první rychlý trénink nejdřív za {n} dne.', other: 'Po závodě jen lehce, první rychlý trénink nejdřív za {n} dní.' },
        graduated: 'Zvládáš 30 minut souvisle: pokračuje běžecký plán.',
        softenedShorten: 'Hlavní část zkrácená asi o třetinu podle kontroly připravenosti.',
        softenedEasy: 'Místo klíčového tréninku lehký běh podle kontroly připravenosti.',
        softenedMove: 'Hlavní část přesunutá o den podle kontroly připravenosti.',
        tuneUpDropped: 'Přípravný závod vynechán: zdravotní otázky nejsou v pořádku nebo jsou starší než rok.',
        timeBased: 'Dlouhý běh podle času: u pomalejšího tempa chrání před přetížením.'
      },
      readiness: {
        green: 'Trénuj podle plánu', yellow: 'Zkrať hlavní část asi o třetinu, nebo ji přesuň o den', red: 'Dnes jen lehký běh nebo volno',
        yellowRace: 'Závod je dnes: neměníme ho, ale rozběhni ho opatrněji a podle pocitu',
        redRace: 'Dnes závodit není rozumné. Zvaž, jestli na start jít',
        redTest: 'Dnes bez testu. Jen lehký běh nebo volno, test počká',
        reason: {
          ill: 'Dnes se necítíš zdravě.', pain: 'Něco tě bolí.', runPain: 'Při běhu v posledních dnech se ozvala bolest.', runPainMild: 'Při běhu v posledních dnech se ozvala mírná bolest.',
          recentIll: 'V posledních dnech tu byla nemoc.', recentPain: 'V posledních dnech tě něco bolelo.', fatigue: 'Vysoká únava.', soreness: 'Silně bolavé svaly.',
          persistentPain: 'Bolest se vrací nebo trvá.', restingHr: 'Ranní tep je zvýšený.', lowReadiness: 'Nízké zotavení.', efficiency: 'Tep při lehkém běhu je vyšší než obvykle.',
          hardRun: 'Poslední běh byl na tvoje poměry hodně těžký (úsilí nebo tep).'
        }
      },
      health: {
        persistentPain: { title: 'Zastav a nech bolest prohlédnout', text: 'Bolest se vrací nebo trvá. Běh teď vynech a zajdi k lékaři nebo fyzioterapeutovi. Až bolest odezní, potvrď to a vrátíme se postupně.' },
        pain: { title: 'Bolest: jen lehce, nebo volno', text: 'Dokud neproběhne lehký běh bez bolesti, plán je bez rychlých a dlouhých běhů. Když bolest neustupuje, zajdi k lékaři nebo fyzioterapeutovi.' },
        painSevere: { title: 'Silná bolest: tři dny bez běhu', text: 'Po silné bolesti nebo běhu ukončeném pro bolest má plán volno. Když bolest neustoupí nebo se vrátí, zajdi k lékaři nebo fyzioterapeutovi.' },
        painReturn: { title: 'Návrat po bolesti', text: 'Několik krátkých lehkých běhů bez bolesti, pak se plán vrátí k tempům a dlouhým běhům.' },
        ill: { title: 'Nemoc: dnes volno', text: 'S horečkou nebo při nemoci neběhej. Po uzdravení začneme lehce.' },
        illReturn: { title: 'Návrat po nemoci', text: 'Po nemoci jen lehké kratší běhy, rychlé a dlouhé až později.' },
        doctor: { title: 'Nejdřív k lékaři', text: 'Podle odpovědí na zdravotní otázky je plán krátký, lehký a bez přidávání. Poraď se s lékařem, jaká zátěž je pro tebe v pořádku.' },
        painCleared: 'Bolest odezněla', doctorConfirmed: 'Lékař běh schválil'
      },
      proposal: {
        initial: 'Test {what} za {time} ({date}): skóre kondice {to} (číslo, ze kterého počítáme tréninková tempa). Potvrdit tempa a spustit plán.',
        anchorUp: '{what} z {date}: skóre kondice {from} → {to}. Z vyššího skóre vycházejí rychlejší tréninková tempa.',
        anchorDown: '{what} z {date}: skóre kondice {from} → {to}. Z nižšího skóre vycházejí pomalejší tréninková tempa.',
        trendUp: { one: '{n} rychlý trénink šel lehčeji než plán. Navrhujeme skóre kondice o 1 bod výš, tedy o něco rychlejší tempa.', few: '{n} rychlé tréninky po sobě šly lehčeji než plán. Navrhujeme skóre kondice o 1 bod výš, tedy o něco rychlejší tempa.', many: '{n} rychlého tréninku po sobě šlo lehčeji než plán. Navrhujeme skóre kondice o 1 bod výš, tedy o něco rychlejší tempa.', other: '{n} rychlých tréninků po sobě šlo lehčeji než plán. Navrhujeme skóre kondice o 1 bod výš, tedy o něco rychlejší tempa.' },
        retest: 'Po delší pauze je čas na kontrolní test. Vyber den, plán se jinak nezmění.',
        volumeReady: 'Na test 5 km naplno už máš dost naběháno. Nastaví ti přesná tempa.',
        scoreOld: 'Tempa vycházejí z výsledku staršího než půl roku. Kontrolní test je zpřesní.',
        testGivenUp: 'První test se zatím nepovedlo zaběhnout, plán jede podle pocitu. Chceš vybrat nový den?',
        graduated: 'Zvládáš 30 minut souvisle. Kontrolní test 5 km nastaví tempa.',
        doseIncrease: 'Plán plníš ({pct} %) a kondice se drží. Můžeš přidat jeden běh týdně nebo 10 % objemu.',
        addRun: 'Přidat jeden běh týdně', addVolume: 'Přidat 10 % kilometrů', schedule: 'Naplánovat test',
        realignResult: 'Cíle dalších týdnů podle toho, co je odběháno: vrchol {to} km místo {from} km týdně.',
        realign: { one: '{n} trénink vynechán. Přerovnáme plán?', few: '{n} tréninky po sobě vynechány. Přerovnáme plán?', many: '{n} tréninku po sobě vynecháno. Přerovnáme plán?', other: '{n} tréninků po sobě vynecháno. Přerovnáme plán?' },
        accept: 'Potvrdit nová tempa', decline: 'Ponechat současná'
      },
      warning: {
        planShort: { one: 'Do závodu zbývá jen {n} týden, plán je kratší než obvykle.', few: 'Do závodu zbývají jen {n} týdny, plán je kratší než obvykle.', many: 'Do závodu zbývá jen {n} týdne, plán je kratší než obvykle.', other: 'Do závodu zbývá jen {n} týdnů, plán je kratší než obvykle.' },
        planLong: { one: 'Do závodu zbývá {n} týden, plán je delší než obvykle.', few: 'Do závodu zbývají {n} týdny, plán je delší než obvykle.', many: 'Do závodu zbývá {n} týdne, plán je delší než obvykle.', other: 'Do závodu zbývá {n} týdnů, plán je delší než obvykle.' },
        planExtended: { one: 'Aby příprava byla bezpečná, má plán {n} týden.', few: 'Aby příprava byla bezpečná, má plán {n} týdny.', many: 'Aby příprava byla bezpečná, má plán {n} týdne.', other: 'Aby příprava byla bezpečná, má plán {n} týdnů.' },
        bridge: { one: 'Plán začne {n} týdnem přípravy na plán.', few: 'Plán začne {n} týdny přípravy na plán.', many: 'Plán začne {n} týdne přípravy na plán.', other: 'Plán začne {n} týdny přípravy na plán.' },
        longShort: 'Nejdelší běh v plánu bude asi {km} km ({pct} % závodu). Počítej s tím, že závěr závodu bude náročný.',
        testAfterBreak: 'Test 5 km naplno je až {date}, po návratu z pauzy nebo závodu.',
        breakStart: { one: 'Po {n} dni bez běhu plán začne zlehka, asi na {pct} % dřívějšího objemu.', few: 'Po {n} dnech bez běhu plán začne zlehka, asi na {pct} % dřívějšího objemu.', many: 'Po {n} dne bez běhu plán začne zlehka, asi na {pct} % dřívějšího objemu.', other: 'Po {n} dnech bez běhu plán začne zlehka, asi na {pct} % dřívějšího objemu.' },
        startDelayed: 'Kvůli nemoci plán začne až {date}. Před startem si znovu projdi zdravotní otázky.',
        fromRuns: 'Poslední běhy ukazují víc než zadané kilometry: plán začne zhruba na {km} km týdně.',
        volumeCapped: 'Podle odpovědí na zdravotní otázky má plán nejvýš {km} km týdně a nepřidává. Poraď se s lékařem.',
        adjacentDays: 'Běžecké dny jsou hned po sobě. Když to půjde, nech mezi nimi aspoň den volna.',
        testTooLong: 'Na test 5 km naplno je zatím naběháno málo. Plán začne konverzačním testem a podle pocitu.',
        screeningMissing: 'Zdravotní otázky nejsou zodpovězené. Do té doby je plán bez tréninků a testů naplno.',
        intensityLimited: 'Podle odpovědí na zdravotní otázky je plán bez rychlých tréninků. Než začneš s námahou, poraď se s lékařem.',
        scoreOld: 'Poslední výsledek je starší než půl roku, tempa nastaví nový test.',
        raceDateProposed: 'Bez data závodu: plán počítá se závodem {date}.',
        customDistance: 'Plán je pro nejbližší standardní vzdálenost {distance}.',
        weekly30: 'Na maraton je dobré běhat aspoň 30 km týdně po čtyři týdny a déle.',
        weekly16: 'Na půlmaraton je dobré běhat aspoň 16 km týdně.',
        long90: 'Na maraton je potřeba nedávný souvislý běh aspoň 90 minut.',
        continuous30: 'Plán začne částí Od chůze k běhu.',
        addThirdDay: 'Se dvěma dny týdně je plán úzký. Přidej třetí den, až to půjde.',
        screeningNotCleared: 'Než začneš s maximálním výkonem, poraď se s lékařem. Do té doby plán vychází z úsilí, bez testu naplno.',
        effortBased: 'Doporučujeme plán podle úsilí.',
        qualityReduced: 'V těchto dnech nejde dodržet 48 hodin mezi náročnými tréninky, plán má méně rychlých tréninků.',
        testGap: 'V nejbližších dnech není den bez náročného běhu předtím, test je i tak naplánovaný.',
        testDateIgnored: 'Vybraný den testu se nedá použít, test je na nejbližším vhodném dni.'
      },
      error: {
        noDays: 'Vyber aspoň jeden běžecký den.',
        raceDatePast: 'Datum závodu už proběhlo.',
        raceTooSoon: 'Do závodu je příliš málo času na plán.',
        ageMin: 'Plány VEYVO jsou pro běžce od {min} let.',
        minDays: 'Na tuhle vzdálenost jsou potřeba aspoň {need} běžecké dny v týdnu. Přidej dny, nebo zvol kratší vzdálenost či Kondici.',
        doctorFirst: 'Podle odpovědí na zdravotní otázky nejdřív k lékaři. Do té doby plán na půlmaraton ani maraton nejde vytvořit, zvol kratší vzdálenost nebo Kondici.',
        raceUnsafe: 'Do tohoto závodu nejde připravit bezpečný plán. Týdny do závodu: {weeks}, potřeba aspoň {neededWeeks}. Nejdelší běh v přípravě: asi {reachableKm} km, na {raceKm} km je potřeba aspoň {neededKm} km. Zvol pozdější termín, kratší vzdálenost nebo Kondici.',
        beginnerDays: 'Od chůze k běhu jsou potřeba aspoň 2 běžecké dny v týdnu.',
        raceTooFar: 'Závod je dál než 60 týdnů. Vytvoř plán později nebo zvol Kondici.',
        noToday: 'Chybí dnešní datum.'
      },
      event: {
        awaitingTest: 'Plán čeká na první test.', testRescheduled: 'Test se posunul.', testPostponed: 'Test odložen kvůli připravenosti.', testGivenUp: 'Plán pokračuje podle pocitu, bez prvního testu.',
        testConfirm: 'V den testu je zapsaný běh. Byl to test?', testMissed: 'Proběhl test? Žádný běh z toho dne tu zatím není.', testUnusable: 'Zapsaný test nejde použít k výpočtu temp.', repeatWeek: 'Návrat po pauze: kratší týden.',
        restartBase: 'Návrat po delší pauze.', retestScheduled: 'Naplánovaný kontrolní test.', realign: 'Několik vynechaných tréninků po sobě.',
        finished: 'Plán je u konce.', raceResultMissing: 'Zapiš výsledek závodu.', raceResultLogged: 'Výsledek závodu je zapsaný.',
        raceAtRisk: 'Na závod zatím příprava nestačí.', walkStepBack: 'Po pauze se vracíme o kousek zpět.', goalInvalid: 'Plán nemá platnou vzdálenost závodu.',
        scoreOld: 'Tempa vycházejí ze staršího výsledku.', moveRefused: 'Jeden přesun tréninku nešel použít.', postRace: 'Regenerace po závodě.', screeningExpired: 'Zdravotní otázky jsou starší než rok.',
        tuneUpDropped: 'Přípravný závod vynechán.'
      },
      race: {
        pacing: {
          even: 'Rovnoměrně od startu do cíle.',
          start: 'Prvních {km} km o 0–3 % pomaleji ({fast}–{slow} /km), pak {pace} /km.',
          never: 'Na začátku nikdy rychleji než tohle tempo.'
        },
        target: 'Podle aktuální kondice vychází závod na {time} ({pace} /km).',
        targetSlowHalf: 'Podle aktuální kondice doporučujeme závod na {time} ({pace} /km). Je to z pomalejší poloviny pravděpodobného rozpětí, protože odhad je méně jistý.',
        warmup: {
          '5k': 'Rozklus 10–15 min, běžecká cvičení, 4–6 rovinek.', '10k': 'Rozklus 10–15 min, běžecká cvičení, 4–6 rovinek.',
          half: 'Rozklus 5–10 min, 2–4 rovinky.', marathon: 'Bez rozklusu: první 1–3 km zvolna.'
        },
        fuel: {
          '5k': 'Bez paliva.', '10k': 'Bez paliva, nad 60 min volitelně.', half: 'Nad 75–90 min 30–60 g sacharidů za hodinu.',
          marathon: '36–48 h před závodem víc sacharidů, v závodě 60 g/h (60–90 g/h jen po nácviku).'
        },
        caffeine: 'Kofein jen pokud ho máš vyzkoušený z tréninku.',
        hydration: 'Pij podle žízně.',
        hyponatremia: 'Nad 4 hodiny nepij víc, než chce žízeň: moc vody ředí sodík v krvi a může být nebezpečné.',
        hrCap: { half: 'Prvních 5 km drž tep do {bpm} tepů za minutu.', marathon: 'Prvních 60–90 min drž tep do {bpm} tepů za minutu.' },
        heat: 'V teple nad 12 °C počítej asi s 0,5–0,6 % pomalejším časem na každý stupeň.',
        recovery: {
          '5k': '1–2 dny lehce, kontrolní test asi po týdnu.', '10k': '3–5 dní lehce, kontrolní test asi po týdnu.',
          half: '7–10 dní lehce, kontrolní test asi po 2 týdnech.', marathon: 'Aspoň 7 dní lehce, 2–3 týdny bez tvrdé práce, test po 3–4 týdnech.'
        },
        firstMarathon: 'První maraton: raději pomalejší tempo, závěr bývá nejtěžší.',
        effort: 'Bez cílového času: běž podle pocitu, první polovinu volněji než druhou.'
      },
      term: {
        fitnessScore: 'Skóre kondice je jedno číslo odhadnuté z tvého závodu nebo testu. Čím je vyšší, tím rychlejší tempa ti plán nastaví.'
      }
    },
    en: {
      session: {
        easy: { name: 'Easy run {km} km', purpose: 'Aerobic base. Easy enough to hold a conversation.' },
        recovery: { name: 'Recovery run {min} min', purpose: 'Very easy, the day after a hard session. Slower is better.' },
        runWalk: { name: 'Run-walk {reps}× {run} / {walk}', nameContinuous: 'Continuous run {min} min', purpose: 'Run and walk as in the walk-to-run plan. Run easy enough to talk.' },
        long: { name: 'Long run {km} km', nameTime: 'Long run {duration}', purpose: 'Relaxed long run; when in doubt, go slower.' },
        longFastFinish: { name: 'Fast-finish long run {km} km', purpose: 'Mostly easy, the last {finish} km at half-marathon pace.' },
        longMp: { name: 'Long run {km} km with marathon pace', purpose: 'Easy long run with segments at marathon pace.' },
        mediumLong: { name: 'Medium-long run {min} min', purpose: 'Easy, at least 60 hours before the long run.' },
        hillSprints: { name: 'Easy {km} km + hill sprints', purpose: 'After an easy run, short fast hill strides; always walk back down.' },
        hills: { name: 'Hill repeats {reps}× {m} m', purpose: 'Uphill reps at 5 km effort; walk back down.' },
        fartlek: { name: 'Fartlek {min} min', purpose: 'Continuous run with pace changes; the jog is twice as long as the fast part.' },
        tempo: { name: 'Tempo run {min} min', purpose: 'Continuous at threshold pace (you could hold it for about an hour), comfortably hard.' },
        subThreshold: { name: 'Sub-threshold reps {reps}× {km} km', purpose: 'Reps a little easier than threshold (a pace you could hold for about an hour), with a short rest.' },
        cruise: { name: 'Cruise intervals {reps}× {km} km', purpose: 'Reps at threshold pace with a short jog.' },
        intervals: { name: 'Intervals {reps}× {m} m', purpose: 'Reps at 3–5 km pace with a jog between them.' },
        reps: { name: 'Repetitions {reps}× {m} m', purpose: 'Short fast reps with a long rest, relaxed.' },
        tenKPace: { name: '{reps}× {km} km at 10 km pace', purpose: 'Reps at your 10 km race pace.' },
        halfPace: { name: '{reps}× {km} km at half-marathon pace', nameContinuous: '{km} km continuous at half-marathon pace', purpose: 'Specific work at half-marathon pace.' },
        marathonPace: { name: '{reps}× {km} km at marathon pace', purpose: 'Reps at marathon pace with a steadier kilometre between them.' },
        pyramid: { name: 'Pyramid {km} km', purpose: 'Changing paces: easy, marathon, half marathon and 10 km.' },
        timeTrial: { name: '5 km time trial', purpose: 'Warm up, run 5 km all out, cool down. Your paces are recalculated from the result.' },
        talkTest: { name: '20 min conversation test', purpose: '20 minutes easy enough to talk. Walking is fine.' },
        tuneUp: { name: 'Tune-up race {distance}', purpose: 'A tune-up race instead of the long run. It checks your pace and race routine.' },
        race: { name: 'Race {distance}', purpose: 'Your goal race.' }
      },
      step: {
        warmup: 'Warm-up', drills: 'Drills', stride: 'Stride', jog: 'Jog', walk: 'Walk', cooldown: 'Cool-down',
        allOut: 'All-out', rest: 'Rest', conversational: 'Conversational', run: 'Run', hillSprint: 'Hill sprint',
        hill: 'Uphill', fast: 'Fast', race: 'Race', easy: 'Easy', marathon: 'Marathon pace',
        half: 'Half-marathon pace', tenK: '10 km pace', float: 'Steady', threshold: 'Threshold', interval: 'Interval'
      },
      desc: {
        pace: 'Pace {fast}–{slow} /km.', hrCap: 'Heart rate up to {bpm}.', effort: 'By feel.', talk: 'Easy enough to talk.',
        warmup: 'Warm-up {min} min · running drills · {strides} strides.', cooldown: 'Cool-down {min} min.',
        warmupShort: 'Warm-up {min} min · {strides} strides.', cooldownShort: 'Cool-down {min} min.',
        strides: { one: 'Finish with {n} stride.', other: 'Finish with {n} strides.' },
        stopRule: 'If the reps slow down, stop the main set and jog home easy.'
      },
      count: {
        strides: { one: '{n} stride', other: '{n} strides' },
        weeks: { one: '{n} week', other: '{n} weeks' }
      },
      phase: {
        base: 'Base phase', build: 'Build phase', specific: 'Specific phase', taper: 'Taper',
        race: 'Race week', walkToRun: 'Walk to run', bridge: 'Getting ready'
      },
      kind: { build: 'Training week', recovery: 'Recovery week', taper: 'Taper', race: 'Race week', test: 'Test week' },
      zone: { z1: 'Recovery', z2: 'Endurance', z3: 'Tempo', z4: 'Threshold', z5: 'Intervals' },
      reason: {
        volumeFollows: 'Target {target} km: at most a tenth more than the {done} km you last ran.',
        fitsDays: 'Target {target} km: these running days cannot safely hold more.',
        volumeHold: 'Target {target} km stays the same: last time you ran {done} of {asked} km.',
        effortLift: 'Target {target} km: last week you ran {done} km and it was easy, so we add more.',
        effortHold: 'Target {target} km, no increase: last week\'s runs were harder than they should have been (effort or heart rate).',
        effortEase: 'Target {target} km, a little less: last week\'s runs were too hard for you (effort or heart rate).',
        lightWeek: 'Target {target} km: your last week was lighter ({done} km), so we build back step by step.',
        rebuild: 'Target {target} km: after the break we add a little each week, last time {done} km.',
        novice: 'Target {target} km: new runners add at most 30% over two weeks ({done} km).',
        longCap: 'Long run at most {km} km (1.1× your longest run in 30 days).',
        longAbsCap: 'Long run at most {km} km: the cap for this distance.',
        afterBreakLong: 'Long run at most {km} km: after the break it grows step by step.',
        longShare: 'Long run at most {km} km so it stays within {share}% of the week.',
        recoveryWeek: 'Recovery week: about a quarter fewer kilometres so your body can recover.',
        taper: 'Taper: about {pct}% of peak volume.',
        raceWeek: 'Race week: about {pct}% of peak volume, the race not counted.',
        tuneUp: 'A tune-up race instead of the long run.',
        repeatWeek: { one: 'After {n} day off you come back at about three quarters of your earlier volume.', other: 'After {n} days off you come back at about three quarters of your earlier volume.' },
        restartBase: { one: 'After {n} day off we start gently again: about {pct}% of your earlier volume and no fast sessions.', other: 'After {n} days off we start gently again: about {pct}% of your earlier volume and no fast sessions.' },
        retest: 'A check-up test after the break: your paces follow its result.',
        retestDue: 'A check-up test after six weeks.',
        retestChosen: 'A check-up test on the day chosen for it.',
        beforeTest: 'Easy run: no hard session in the two days before a 5 km test.',
        recentLong: 'An easy run instead of the long run: you ran about as far in the last two days.',
        weekDone: 'The week’s volume is done, so the rest of it is shorter.',
        afterRaceWeek: 'Target {target} km: volume comes back step by step after the race.',
        afterRaceRest: 'Rest after the race so your body can recover.',
        afterIllness: 'After illness only easy and short, with no fast sessions.',
        illRest: 'Rest while you are ill. We do not make the session up.',
        painRest: 'Rest: three days without running after strong pain or a run stopped by pain.',
        testMissed: 'A test was planned, but there is no run from that day yet.',
        weekLimited: 'Target {target} km: rest days and shorter runs after illness, pain or a race made the week lighter.',
        lowFrequency: 'A lighter step: 20 minutes non-stop needs more regular running, at least twice a week.',
        painStop: 'Rest: the pain keeps coming back. Have it looked at before you run again.',
        healthCap: 'Target {target} km: less volume and no growth because of your health answers.',
        hardGrowth: 'Less fast work: the hard minutes of a week grow step by step.',
        raceTough: 'Your longest recent run is {km} km: expect a tough finish in the race.',
        keySpacing: 'Easy run instead of a fast session: hard sessions need at least 48 hours between them.',
        screeningNotCleared: 'No all-out efforts. Talk to a doctor before any all-out effort.',
        addThirdDay: 'Try adding a third running day; the plan will be better balanced.',
        qualityReduced: 'Fewer fast sessions: these days do not allow 48 hours between hard sessions.',
        easyShare: 'Shorter main set: at least 75% of the time should be easy.',
        testRescheduled: 'Test moved to the next suitable day.',
        testPostponed: 'Test postponed: after the readiness check it is not a good idea today.',
        testTooLong: 'A conversation test instead of an all-out one: 5 km all out is too much compared with your recent runs.',
        tuneUpTooLong: 'Tune-up race left out: it is too long compared with your recent runs.',
        tuneUpPostponed: 'Tune-up race left out today: after the readiness check only easy running or rest.',
        tuneUpShorter: 'A shorter tune-up race, so it is not much longer than your recent runs.',
        afterRace: 'Easy run: a few days without fast sessions after a race.',
        afterBreak: 'Easy run: no fast sessions yet after the break.',
        recentPain: 'Easy run: you reported pain in the last few days.',
        beforeRace: 'Easy run: no hard session in the last days before the race.',
        intensityLimited: 'No fast sessions because of your health answers.',
        raceRed: 'After the readiness check, racing today is not sensible. Think about whether to start, and talk to a doctor.',
        raceNotReady: 'Your training does not cover this distance yet. Consider a shorter race or a later date.',
        moveRefused: 'The move could not be used: that day holds a race or a test, or is too close to a race.',
        notCompleted: 'We repeat the step that was not finished yet.',
        stepBack: 'After the break we go back a little so the return is safe.',
        booked: 'A library session is booked for this day.',
        displaced: 'Another session was moved to this day.',
        moved: 'Session moved to {date}.',
        skipped: 'Session skipped. We do not make it up.',
        rest: 'Rest instead of the session.',
        override: 'Changed as you chose.',
        postRace: { one: 'Easy running only after the race; the first fast session in {n} day at the earliest.', other: 'Easy running only after the race; the first fast session in {n} days at the earliest.' },
        graduated: 'You can run 30 minutes non-stop: the running plan continues.',
        softenedShorten: 'Main set cut by about a third after the readiness check.',
        softenedEasy: 'An easy run instead of the key session after the readiness check.',
        softenedMove: 'Main set moved by a day after the readiness check.',
        tuneUpDropped: 'Tune-up race dropped: the health answers are not clear or are over a year old.',
        timeBased: 'Long run by time: at a slower pace this protects you from overload.'
      },
      readiness: {
        green: 'Train as planned', yellow: 'Cut the main set by about a third, or move it by a day', red: 'Only an easy run or rest today',
        yellowRace: 'Race day: we do not change it, but start more carefully and by feel',
        redRace: 'Racing today is not sensible. Think about whether to start',
        redTest: 'No test today. Only an easy run or rest; the test can wait',
        reason: {
          ill: 'You do not feel well.', pain: 'Something hurts.', runPain: 'You had pain on a run in the last few days.', runPainMild: 'You had mild pain on a run in the last few days.',
          recentIll: 'You were ill in the last few days.', recentPain: 'Something hurt in the last few days.', fatigue: 'High fatigue.', soreness: 'Very sore muscles.',
          persistentPain: 'The pain keeps coming back or does not go away.', restingHr: 'Your morning heart rate is raised.', lowReadiness: 'Low recovery.', efficiency: 'Your heart rate on easy runs is higher than usual.',
          hardRun: 'Your last run was very hard for you (effort or heart rate).'
        }
      },
      health: {
        persistentPain: { title: 'Stop and have the pain looked at', text: 'The pain keeps coming back or does not go away. Leave running out for now and see a doctor or a physiotherapist. Once it is gone, confirm it and we come back step by step.' },
        pain: { title: 'Pain: easy only, or rest', text: 'Until you have an easy run without pain, the plan has no fast and no long runs. If the pain does not ease, see a doctor or a physiotherapist.' },
        painSevere: { title: 'Strong pain: three days without running', text: 'After strong pain or a run stopped by pain the plan has days off. If the pain does not ease or comes back, see a doctor or a physiotherapist.' },
        painReturn: { title: 'Coming back after pain', text: 'A few short easy runs without pain, then the plan returns to fast and long runs.' },
        ill: { title: 'Ill: rest today', text: 'Do not run with a fever or while you are ill. Once you are well, we start easy.' },
        illReturn: { title: 'Coming back after illness', text: 'After illness only short easy runs; fast and long ones come later.' },
        doctor: { title: 'See a doctor first', text: 'Because of your health answers the plan is short, easy and does not grow. Ask a doctor what load is right for you.' },
        painCleared: 'The pain is gone', doctorConfirmed: 'A doctor approved running'
      },
      proposal: {
        initial: '{what} test in {time} ({date}): fitness score {to} (the number your training paces come from). Confirm the paces and start the plan.',
        anchorUp: '{what} on {date}: fitness score {from} → {to}. A higher score gives faster training paces.',
        anchorDown: '{what} on {date}: fitness score {from} → {to}. A lower score gives slower training paces.',
        trendUp: { one: '{n} fast session felt easier than planned. We suggest a fitness score 1 point higher, so slightly faster paces.', other: '{n} fast sessions in a row felt easier than planned. We suggest a fitness score 1 point higher, so slightly faster paces.' },
        retest: 'After a longer break it is time for a check-up test. Choose a day; the rest of the plan stays as it is.',
        volumeReady: 'You now run enough for a 5 km all-out test. It will set exact paces.',
        scoreOld: 'Your paces come from a result over half a year old. A check-up test will sharpen them.',
        testGivenUp: 'The first test has not been run yet, so the plan goes by feel. Choose a new day?',
        graduated: 'You can run 30 minutes non-stop. A 5 km test will set your paces.',
        doseIncrease: 'You are following the plan ({pct}%) and your fitness holds. You can add one run a week or 10% volume.',
        addRun: 'Add one run a week', addVolume: 'Add 10% more kilometres', schedule: 'Schedule the test',
        realignResult: 'Targets of the coming weeks follow what you have run: peak {to} km instead of {from} km a week.',
        realign: { one: '{n} session missed. Shall we rearrange the plan?', other: '{n} sessions missed in a row. Shall we rearrange the plan?' },
        accept: 'Confirm new paces', decline: 'Keep current paces'
      },
      warning: {
        planShort: { one: 'Only {n} week to the race; the plan is shorter than usual.', other: 'Only {n} weeks to the race; the plan is shorter than usual.' },
        planLong: { one: '{n} week to the race; the plan is longer than usual.', other: '{n} weeks to the race; the plan is longer than usual.' },
        planExtended: { one: 'To keep the preparation safe, the plan has {n} week.', other: 'To keep the preparation safe, the plan has {n} weeks.' },
        bridge: { one: 'The plan starts with {n} week of getting ready.', other: 'The plan starts with {n} weeks of getting ready.' },
        longShort: 'The longest run in the plan will be about {km} km ({pct}% of the race). Expect a tough finish.',
        testAfterBreak: 'The 5 km all-out test comes on {date}, after the return from the break or race.',
        breakStart: { one: 'After {n} day without running the plan starts gently, at about {pct}% of your earlier volume.', other: 'After {n} days without running the plan starts gently, at about {pct}% of your earlier volume.' },
        startDelayed: 'Because of illness the plan starts on {date}. Go through the health questions again before it starts.',
        fromRuns: 'Your latest runs show more than you entered: the plan starts at about {km} km a week.',
        volumeCapped: 'Because of your health answers the plan has at most {km} km a week and does not grow. Talk to a doctor.',
        adjacentDays: 'Your running days are back to back. Leave at least one rest day between them when you can.',
        testTooLong: 'You do not run enough yet for a 5 km all-out test. The plan starts with a conversation test and by feel.',
        screeningMissing: 'The health questions are not answered. Until then the plan has no all-out sessions or tests.',
        intensityLimited: 'Because of your health answers the plan has no fast sessions. Talk to a doctor before hard exercise.',
        scoreOld: 'Your last result is over half a year old; a new test will set the paces.',
        raceDateProposed: 'No race date: the plan assumes a race on {date}.',
        customDistance: 'The plan is for the nearest standard distance, {distance}.',
        weekly30: 'For a marathon, aim for at least 30 km a week for four weeks or more.',
        weekly16: 'For a half marathon, aim for at least 16 km a week.',
        long90: 'A marathon needs a recent non-stop run of at least 90 minutes.',
        continuous30: 'The plan starts with the walk-to-run part.',
        addThirdDay: 'With two days a week the plan is tight. Add a third day when you can.',
        screeningNotCleared: 'Talk to a doctor before any all-out effort. Until then the plan is based on effort, with no all-out test.',
        effortBased: 'We recommend an effort-based plan.',
        qualityReduced: 'Your days do not allow 48 hours between hard sessions, so the plan has fewer fast sessions.',
        testGap: 'No day soon follows an easy day; the test is scheduled anyway.',
        testDateIgnored: 'The chosen test day cannot be used, so the test is on the next suitable day.'
      },
      error: {
        noDays: 'Choose at least one running day.',
        raceDatePast: 'The race date has already passed.',
        raceTooSoon: 'There is too little time before the race for a plan.',
        ageMin: 'VEYVO plans are for runners aged {min} or over.',
        minDays: 'This distance needs at least {need} running days a week. Add days, or choose a shorter distance or Get fitter.',
        doctorFirst: 'Because of your health answers, see a doctor first. Until then a half marathon or marathon plan is not possible; choose a shorter distance or Get fitter.',
        raceUnsafe: 'A safe plan for this race is not possible. Weeks to the race: {weeks}, at least {neededWeeks} needed. Longest run in the preparation: about {reachableKm} km; {raceKm} km needs at least {neededKm} km. Choose a later date, a shorter distance or Get fitter.',
        beginnerDays: 'Walk to run needs at least 2 running days a week.',
        raceTooFar: 'The race is more than 60 weeks away. Create the plan later or choose Get fitter.',
        noToday: 'Today’s date is missing.'
      },
      event: {
        awaitingTest: 'The plan is waiting for the first test.', testRescheduled: 'The test moved.', testPostponed: 'The test was postponed because of your readiness.', testGivenUp: 'The plan goes on by feel, without the first test.',
        testConfirm: 'A run is logged on the test day. Was it the test?', testMissed: 'Did the test happen? There is no run from that day yet.', testUnusable: 'The logged test cannot be used to calculate paces.', repeatWeek: 'Back after a break: a shorter week.',
        restartBase: 'Coming back after a longer break.', retestScheduled: 'A check-up test is scheduled.', realign: 'Several sessions missed in a row.',
        finished: 'The plan is finished.', raceResultMissing: 'Log your race result.', raceResultLogged: 'Your race result is logged.',
        raceAtRisk: 'Your training does not cover the race yet.', walkStepBack: 'After the break we go back a little.', goalInvalid: 'The plan has no valid race distance.',
        scoreOld: 'Your paces come from an older result.', moveRefused: 'One moved session could not be used.', postRace: 'Post-race recovery.', screeningExpired: 'Your health answers are over a year old.',
        tuneUpDropped: 'Tune-up race dropped.'
      },
      race: {
        pacing: {
          even: 'Even pace from start to finish.',
          start: 'The first {km} km 0–3% slower ({fast}–{slow} /km), then {pace} /km.',
          never: 'Never faster than this pace at the start.'
        },
        target: 'Your current fitness suggests racing for {time} ({pace} /km).',
        targetSlowHalf: 'With your current fitness we suggest racing for {time} ({pace} /km). It is from the slower half of the likely range, because the estimate is less certain.',
        warmup: {
          '5k': 'Jog 10–15 min, drills, 4–6 strides.', '10k': 'Jog 10–15 min, drills, 4–6 strides.',
          half: 'Jog 5–10 min, 2–4 strides.', marathon: 'No warm-up: the first 1–3 km easy.'
        },
        fuel: {
          '5k': 'No fuel.', '10k': 'No fuel; optional over 60 min.', half: 'Over 75–90 min, 30–60 g of carbohydrate an hour.',
          marathon: 'More carbohydrate 36–48 h before; 60 g/h in the race (60–90 g/h only if practised).'
        },
        caffeine: 'Caffeine only if you have tried it in training.',
        hydration: 'Drink to thirst.',
        hyponatremia: 'Over 4 hours, do not drink more than thirst asks: too much water dilutes the sodium in your blood and can be dangerous.',
        hrCap: { half: 'First 5 km: keep your heart rate up to {bpm} bpm.', marathon: 'First 60–90 min: keep your heart rate up to {bpm} bpm.' },
        heat: 'In heat above 12 °C expect about 0.5–0.6% slower per degree.',
        recovery: {
          '5k': '1–2 easy days, a check-up test after about a week.', '10k': '3–5 easy days, a check-up test after about a week.',
          half: '7–10 easy days, a check-up test after about 2 weeks.', marathon: 'At least 7 easy days, 2–3 weeks without hard work, a test after 3–4 weeks.'
        },
        firstMarathon: 'First marathon: choose the slower pace, the end is usually the hardest.',
        effort: 'No goal time: run by feel, the first half easier than the second.'
      },
      term: {
        fitnessScore: 'The fitness score is one number estimated from your race or test. The higher it is, the faster the paces your plan sets.'
      }
    }
  };
  deepFreeze(MESSAGES);
  if (I18n && typeof I18n.register === 'function') I18n.register('planner', MESSAGES);

  function t(key, params, locale) {
    if (I18n && typeof I18n.t === 'function') return I18n.t('planner.' + key, params, locale);
    return key;
  }

  // ---------------------------------------------------------------- small domain helpers

  function normLocale(locale) { return Workouts.normalizeLocale(locale); }
  function goalKeyOfMeters(meters) {
    if (!isNum(meters) || meters <= 0) return null;
    let best = null, dist = Infinity;
    for (const key of RACE_GOALS) {
      const d = Math.abs(Math.log(meters / GOALS[key]));
      if (d < dist) { dist = d; best = key; }
    }
    return best;
  }
  function distanceLabel(meters, locale) {
    const km = meters / 1000;
    const text = Number.isInteger(km) ? String(km) : km.toFixed(1).replace(/\.0$/, '');
    return (normLocale(locale) === 'cs' ? text.replace('.', ',') : text) + ' km';
  }
  function shortDuration(seconds, locale) {
    if (seconds < 120) return seconds + ' s';
    const min = seconds / 60;
    const text = Number.isInteger(min) ? String(min) : (Math.round(min * 10) / 10).toString();
    return (normLocale(locale) === 'cs' ? text.replace('.', ',') : text) + ' min';
  }
  function dateLabel(date, locale) {
    const [y, m, d] = date.split('-').map(Number);
    return normLocale(locale) === 'cs' ? d + '. ' + m + '. ' + y : y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  function timeLabel(seconds) {
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(r).padStart(2, '0');
  }
  function validDays(days) {
    if (!Array.isArray(days)) return [];
    return Array.from(new Set(days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))).sort((a, b) => a - b);
  }
  function runKm(run) { return Number(run.distance); }
  function runDate(run) { return String(run.date).slice(0, 10); }
  function validRun(run) {
    return isObject(run) && isDateKey(runDate(run)) && isNum(runKm(run)) && runKm(run) > 0 && isNum(Number(run.movingSeconds)) && Number(run.movingSeconds) > 0;
  }
  /** Runs that may feed volume, breaks and the longest run (M5): plausible pace and distance (VeyvoFitness.plausibleRuns). */
  function countable(runs) { return Fit().plausibleRuns(runs.filter(validRun)); }
  /** A run that was really hard, whatever the plan said (B4): its type, effort >= 8, all-out, a race. */
  function isHardRun(r) {
    return ['tempo', 'intervals', 'race', 'test5k'].includes(r.type) || (isNum(r.effort) && r.effort >= PARAMS.test.hardEffort) || r.allOut === true;
  }
  /** The effort (RPE) a run of this logged type normally costs, when no planned session says it. */
  const TYPE_RPE = Object.freeze({ run: 4, easy: 3, long: 4, tempo: 7, intervals: 8, test5k: 10, race: 10 });
  /**
   * 0.9 (owner): how hard a run really was for the runner, from the effort 1-10, the average heart rate and the feel,
   * against what the session (or the run's type) should cost. 'veryHard' | 'hard' | 'easy' | 'light' (easier than it
   * should be) | null (nothing to tell from: no effort, no heart rate cap, no feel; races and tests say nothing).
   */
  function runStrain(run, expectedRpe, hrCap) {
    if (!isObject(run)) return null;
    const S = PARAMS.strain;
    const expected = isNum(expectedRpe) ? expectedRpe : TYPE_RPE[run.type] || TYPE_RPE.run;
    if (expected >= S.ignoreFromRpe || run.allOut === true) return null;
    const effort = isNum(run.effort) && run.effort >= 1 && run.effort <= 10 ? run.effort : null;
    const hr = Number(run.averageHeartrate);
    const hrOver = isNum(hrCap) && isNum(hr) && hr > 0 && expected <= S.hrFromRpe ? hr - hrCap : null;
    const pain = painOf(run);
    if (effort !== null && (effort >= expected + S.veryHardOver || effort >= S.veryHardEffort && expected <= S.hrFromRpe)) return 'veryHard';
    if (hrOver !== null && hrOver > S.hrVeryHardOver) return 'veryHard';
    if (effort !== null && effort >= expected + S.hardOver || run.feel === 'harder' || hrOver !== null && hrOver > S.hrHardOver
      || run.completion === 'stopped' || pain && (pain.level === null || pain.level > 0)) return 'hard';
    if (effort !== null && effort <= expected - S.lightUnder || run.feel === 'easier') return 'light';
    if (effort !== null && effort <= expected + S.easyOver || hrOver !== null && hrOver <= 0) return 'easy';
    return null;
  }
  /** A real all-out effort: a race, a 5 km test or a confirmed all-out run of 3+ km. */
  function isAllOutRun(r) { return (r.type === 'test5k' || r.type === 'race' || r.allOut === true) && r.allOut !== false && runKm(r) >= 2.5; }
  function painOf(run) {
    if (Runs && typeof Runs.painOf === 'function') {
      try { return Runs.painOf(run); } catch (e) { /* fall through */ }
    }
    return isObject(run && run.pain) ? run.pain : null;
  }
  /** Circular distance between two weekdays (0-6), in days. */
  function circ(a, b) { const d = Math.abs(a - b) % 7; return Math.min(d, 7 - d); }

  /** Screening state at `today` (contract §8): valid 12 months, version must match. */
  function screeningStatus(safety, today) {
    const s = isObject(safety) && isObject(safety.screening) ? safety.screening : null;
    if (!s || s.version !== PARAMS.screening.version || !isDateKey(s.at)) return { answered: false, valid: false, cleared: false, expired: false };
    const [y, m, d] = s.at.split('-').map(Number);
    const until = String(y + 1).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const valid = !isDateKey(today) || today < until;
    const cleared = Array.isArray(s.answers) ? s.answers.every(a => a === false) && s.cleared !== false : s.cleared === true;
    return { answered: true, valid, cleared: valid && cleared, expired: !valid, until };
  }
  /** M6: the serious "yes" answers that still hold (no doctor's confirmation since they were given): { answers } or null. */
  function doctorState(safety) {
    const answers = screeningYes(safety).filter(id => PARAMS.screening.easyOnly.includes(id));
    if (!answers.length || doctorConfirmed(safety)) return null;
    return { answers };
  }
  /** safety.doctorConfirmedAt on or after the day the questions were answered. */
  function doctorConfirmed(safety) {
    const s = isObject(safety) ? safety : {};
    return isDateKey(s.doctorConfirmedAt) && isObject(s.screening) && isDateKey(s.screening.at) && s.doctorConfirmedAt >= s.screening.at;
  }
  /** M6: the volume while a serious "yes" holds: 75 % of the usual week, at most 180 minutes, long run at most 60 minutes. */
  function doctorCapKm(weeklyKm, easyPace) {
    const H = PARAMS.health;
    const km = Math.max(3, Math.min(H.doctorFactor * (weeklyKm || 0), H.doctorMinutes * 60 / easyPace));
    return { km: round05(km), longKm: round1(Math.min(H.doctorLongMinutes * 60 / easyPace, km)) };
  }
  const longestOf = runs => Math.max(0, ...runs.filter(r => !Fit().isLongRace(r)).map(runKm));
  /** The long run a runner does anyway: the median of the longest runs of the last six full weeks that were run (M10), or null. */
  function habitLong(runs, today) {
    const list = [];
    for (let i = 1; i <= 6; i++) {
      const from = addDays(mondayOf(today), -7 * i);
      const km = longestOf(runs.filter(r => runDate(r) >= from && runDate(r) <= addDays(from, 6)));
      if (km > 0) list.push(km);
    }
    if (list.length < 4) return null;
    list.sort((a, b) => a - b);
    return round1(Math.min(list[Math.floor(list.length / 2)], list[Math.floor((list.length - 1) / 2)]));
  }
  function allOutAllowed(safety, today) { return screeningStatus(safety, today).cleared; }
  /** The ids of the health questions answered "yes" (contract §8), whatever their age. */
  function screeningYes(safety) {
    const s = isObject(safety) && isObject(safety.screening) ? safety.screening : null;
    return s && Array.isArray(s.answers) ? PARAMS.screening.ids.filter((id, i) => s.answers[i] === true) : [];
  }
  /**
   * intensityLevel(safety, today) -> 'full' | 'moderate' | 'easy' (0.6 review M6). 'full' needs a valid screening
   * with every answer "no". A "yes" to a heart, chest, fainting, doctor's-limit, pregnancy or recent-illness
   * question means easy running only (it keeps counting after the year is over, until the questions are answered
   * again); any other "yes", and missing or expired answers, mean no I / R / hill / sprint work.
   */
  function intensityLevel(safety, today) {
    const yes = screeningYes(safety);
    if (yes.some(id => PARAMS.screening.easyOnly.includes(id))) return doctorConfirmed(safety) ? 'moderate' : 'easy';
    return screeningStatus(safety, today).cleared ? 'full' : 'moderate';
  }
  const typeAllowed = (type, intensity) => intensity === 'full' || (intensity === 'moderate'
    && (PARAMS.screening.moderateTypes.includes(type) || SESSION_TYPES[type].family !== 'quality') && type !== 'hillSprints' && !SESSION_TYPES[type].allOut)
    || (intensity === 'easy' && (SESSION_TYPES[type].family === 'easy' && type !== 'hillSprints' || ['long', 'mediumLong', 'talkTest', 'race'].includes(type)));

  // ---------------------------------------------------------------- goalOf, gates, planLength

  /** Maps the profile goal to the plan goal (nearest GOALS distance in log distance). */
  function goalOf(profile) {
    const p = isObject(profile) ? profile : {};
    if (p.goalType === 'fitness') return { type: 'fitness', key: 'fitness', meters: null, raceDate: null, targetSeconds: null, custom: false };
    const km = Number(p.goalDistanceKm);
    const meters = isNum(km) && km > 0 ? km * 1000 : 5000;
    const key = goalKeyOfMeters(meters);
    const custom = Math.abs(meters / GOALS[key] - 1) > 0.03;
    return {
      type: 'race', key, meters: GOALS[key],
      raceDate: isDateKey(p.raceDate) ? p.raceDate : null,
      targetSeconds: isNum(p.targetSeconds) && p.targetSeconds > 0 ? p.targetSeconds : null,
      custom
    };
  }
  function goalKeyOf(goal) {
    if (!isObject(goal)) return '5k';
    if (goal.key) return goal.key;
    if (goal.type === 'fitness') return 'fitness';
    return goalKeyOfMeters(goal.meters) || '5k';
  }
  function kmOf(value) { return isNum(value) ? value : isObject(value) && isNum(value.km) ? value.km : null; }

  /** Calendar weeks the 27 NHS walk-to-run sessions take on this many running days (3 a week at most, C6). */
  function walkWeeks(days) {
    const n = Array.isArray(days) && days.length ? Math.min(3, validDays(days).length) : 3;
    return Math.ceil(WALK_TO_RUN_STEPS / Math.max(1, n));
  }

  /** Readiness gates (§5.3). `days` (optional) stretches the walk-to-run weeks when fewer than 3 days are run. */
  function gates(input) {
    const inp = isObject(input) ? input : {};
    const key = goalKeyOf(inp.goal);
    const intake = isObject(inp.intake) ? inp.intake : {};
    const km = kmOf(inp.weeklyKm);
    const longest = isObject(inp.longest30) ? inp.longest30 : null;
    const failed = [];
    if (intake.level === 'beginner') failed.push('continuous30');
    if (key === 'half' && (km === null || km < 16)) failed.push('weekly16');
    if (key === 'marathon' && (km === null || km < 30)) failed.push('weekly30');
    if (key === 'marathon' && (!longest || !isNum(longest.seconds) || longest.seconds < 90 * 60)) failed.push('long90');
    const volumeFailed = failed.some(f => f !== 'continuous30');
    return { ok: failed.length === 0, failed, bridgeWeeks: volumeFailed ? BRIDGE_WEEKS : 0, walkToRunWeeks: failed.includes('continuous30') ? walkWeeks(inp.days) : 0, lowBase: volumeFailed };
  }

  function rangeFor(key, level, lowBase, days) {
    const P = PARAMS.planWeeks;
    if (key === 'fitness') return null;
    let r = P[key];
    if (lowBase && r.low) r = r.low;
    if (level === 'beginner') {
      const after = key === '5k' ? P.walkToRun5k : r;
      const w = walkWeeks(days);
      return { min: w + after.min, max: w + after.max, def: w + after.def };
    }
    return { min: r.min, max: r.max, def: r.def };
  }

  /**
   * planLength({ goal, today, level, weeklyKm, lowBase, startDate, days }) -> { weeks, min, max, preWeeks, status, raceDate, startDate }
   * Weeks run Monday-Sunday from the Monday after today to the week holding the race date. Without a
   * race date the default length is used and the race date proposed (that week's Sunday). A plan longer
   * than the range keeps every week (the extra weeks spread over the phases, `preWeeks` counts them).
   */
  function planLength(input) {
    const inp = isObject(input) ? input : {};
    const today = inp.today;
    const startDate = isDateKey(inp.startDate) ? inp.startDate : addDays(mondayOf(today), 7);
    const key = goalKeyOf(inp.goal);
    if (key === 'fitness') {
      const blocks = PARAMS.fitness.storedBlocks * PARAMS.fitness.blockWeeks;
      const extra = inp.level === 'beginner' ? walkWeeks(inp.days) : 0;
      return { weeks: blocks + extra, min: blocks + extra, max: blocks + extra, preWeeks: 0, status: 'rolling', raceDate: null, startDate };
    }
    const lowBase = inp.lowBase === true;
    const r = rangeFor(key, inp.level, lowBase, inp.days);
    const raceDate = isObject(inp.goal) && isDateKey(inp.goal.raceDate) ? inp.goal.raceDate : null;
    if (!raceDate) {
      return { weeks: r.def, min: r.min, max: r.max, preWeeks: 0, status: 'ok', raceDate: addDays(startDate, 7 * (r.def - 1) + 6), startDate, proposed: true };
    }
    const available = raceDate < startDate ? 0 : daysBetween(startDate, mondayOf(raceDate)) / 7 + 1;
    let status = 'ok';
    if (available < r.min) status = 'short';
    else if (available > r.max) status = 'long';
    return { weeks: available, min: r.min, max: r.max, preWeeks: Math.max(0, available - r.max), status, raceDate, startDate };
  }

  // ---------------------------------------------------------------- week layout

  function quality0(days, level, weeklyHours, singles) {
    if (level === 'beginner') return 0;
    const n = days.length;
    let q = PARAMS.qualityByDays[Math.min(n, 7)];
    const fam = PARAMS.hoursFamily;
    if (weeklyHours === 'lt5') q = Math.min(q, fam.lt5.quality);
    if (weeklyHours === '5to8' && singles) q = n >= 5 ? fam['5to8'].singles[5] : n === 4 ? fam['5to8'].singles[4] : q;
    return Math.min(q, PARAMS.qualityMax);
  }

  function chooseSpread(list, count, fixed) {
    // Picks `count` weekdays from `list` maximizing the minimum circular gap of (chosen ∪ fixed);
    // ties: earlier days. Returns { days, gap }.
    let best = null;
    const n = list.length;
    function minGap(set) {
      const all = set.concat(fixed).sort((a, b) => a - b);
      if (all.length < 2) return 7;
      let g = 7;
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) g = Math.min(g, circ(all[i], all[j]));
      return g;
    }
    function rec(start, chosen) {
      if (chosen.length === count) {
        const g = minGap(chosen);
        if (!best || g > best.gap) best = { days: chosen.slice(), gap: g };
        return;
      }
      for (let i = start; i < n; i++) { chosen.push(list[i]); rec(i + 1, chosen); chosen.pop(); }
    }
    if (count <= 0) return { days: [], gap: minGap([]) };
    if (count >= n) return { days: list.slice(), gap: minGap(list.slice()) };
    rec(0, []);
    return best;
  }

  /**
   * weekLayout(days, { runsPerWeek, quality, longDay }) -> [{ weekday, slot }] for Monday..Sunday.
   * Long run on Sunday (else Saturday, else the last day); quality days keep >= 48 h from each other
   * and from the long run (the gap is circular, so it also holds across weeks); the day after the long
   * run is a recovery run; days not run are 'rest'. `quality` is reduced until the spacing holds.
   */
  function weekLayout(daysInput, options) {
    const opts = isObject(options) ? options : {};
    let days = validDays(daysInput);
    const runs = Number.isInteger(opts.runsPerWeek) && opts.runsPerWeek > 0 && opts.runsPerWeek < days.length ? opts.runsPerWeek : days.length;
    if (runs < days.length) days = chooseSpread(days, runs, []).days.sort((a, b) => a - b);
    const out = [];
    for (let d = 0; d < 7; d++) out.push({ weekday: d, slot: 'rest' });
    if (!days.length) return out;
    let longDay = Number.isInteger(opts.longDay) && days.includes(opts.longDay) ? opts.longDay
      : days.includes(6) ? 6 : days.includes(5) ? 5 : days[days.length - 1];
    out[longDay].slot = 'long';
    const others = days.filter(d => d !== longDay);
    let q = Math.min(Number.isInteger(opts.quality) ? opts.quality : 0, others.length);
    let chosen = [];
    while (q > 0) {
      const pick = chooseSpread(others, q, [longDay]);
      if (pick && pick.gap >= PARAMS.spacing.keyMinDays) { chosen = pick.days; break; }
      q -= 1;
    }
    chosen.sort((a, b) => a - b).forEach((d, i) => { out[d].slot = 'q' + (i + 1); });
    for (const d of others) {
      if (out[d].slot !== 'rest') continue;
      out[d].slot = (longDay + 1) % 7 === d ? 'recovery' : 'easy';
    }
    return out;
  }

  // ---------------------------------------------------------------- pace context

  function easyPaceOf(zones, fallback) {
    if (isObject(zones) && isObject(zones.easy) && isNum(zones.easy.fast) && isNum(zones.easy.slow)) return (zones.easy.fast + zones.easy.slow) / 2;
    return fallback;
  }
  /**
   * Median pace of the easy runs of the last 60 days (a run of today included, as in rebaseFromRuns), or null. A run
   * logged as hard (isHardRun: effort 8+ or all out) is no easy run (review: the fast reference run of the setup day).
   */
  function runsPace(runs, today) {
    const from = addDays(today, -60);
    const paces = (Array.isArray(runs) ? runs : []).filter(r => validRun(r) && runDate(r) <= today && runDate(r) >= from
      && ['easy', 'run', 'long'].includes(r.type) && !isHardRun(r))
      .map(r => Number(r.movingSeconds) / runKm(r)).sort((a, b) => a - b);
    return paces.length ? clamp(paces[Math.floor(paces.length / 2)], 300, 720) : null;
  }
  function fallbackPace(runs, today, beginner) {
    const pace = runsPace(runs, today);
    if (pace === null) return beginner ? PARAMS.effortPace.beginner : PARAMS.effortPace.fallback;
    return pace;
  }
  /** Context passed to every session builder: plain JSON so a Session can be rebuilt (soften). */
  function makeCtx(zones, hr, easyPace, locale, extra) {
    const z = isObject(zones) ? zones : null;
    const h = isObject(hr) && isNum(hr.easyMax) ? { easyMax: hr.easyMax, recoveryMax: isNum(hr.recoveryMax) ? hr.recoveryMax : null, marathonMax: isNum(hr.marathonMax) ? hr.marathonMax : null, lthr: isNum(hr.lthr) ? hr.lthr : null, maxHr: isNum(hr.maxHr) ? hr.maxHr : null } : null;
    return Object.assign({
      locale: normLocale(locale),
      zones: z ? {
        easy: { fast: z.easy.fast, slow: z.easy.slow }, marathon: z.marathon, half: z.half, tenK: z.tenK, fifteenK: z.fifteenK,
        threshold: z.threshold, interval: { fast: z.interval.fast, slow: z.interval.slow }, rep: z.rep, score: z.score
      } : null,
      hr: h,
      easyPace: round1(easyPace),
      walkPace: PARAMS.effortPace.walk
    }, extra || {});
  }
  function paceOf(ctx, which) {
    const z = ctx.zones, e = ctx.easyPace, E = PARAMS.effortPace;
    if (z) {
      if (which === 'T') return z.threshold;
      if (which === 'I') return (z.interval.fast + z.interval.slow) / 2;
      if (which === 'R') return z.rep;
      if (which === 'tenK') return z.tenK;
      if (which === 'HM') return z.half;
      if (which === 'MP') return z.marathon;
      if (which === 'sub1') return z.fifteenK;
      if (which === 'long') return z.easy.slow;
      return e;
    }
    if (which === 'T') return e * E.T;
    if (which === 'I') return e * E.I;
    if (which === 'R') return e * E.R;
    if (which === 'tenK') return e * E.tenK;
    if (which === 'HM' || which === 'sub1') return e * E.HM;
    if (which === 'MP') return e * E.MP;
    if (which === 'long') return e * 1.04;
    return e;
  }

  // ---------------------------------------------------------------- targets

  function pctOfPace(pace, pct) { return pace * (2 - pct); }
  function paceTarget(fast, slow) {
    if (!isNum(fast) || !isNum(slow)) return B.open();
    let f = Math.round(fast), s = Math.round(slow);
    if (f === s) s = f + 1;
    if (!(f < s) || f < Workouts.LIMITS.paceFastest || s > Workouts.LIMITS.paceSlowest) return B.open();
    return B.pace(f, s);
  }
  function singleTarget(ctx, p) { return ctx.zones && isNum(p) ? paceTarget(pctOfPace(p, PARAMS.paceWidth.single), p) : B.open(); }
  function mpTarget(ctx) { return ctx.zones ? paceTarget(pctOfPace(ctx.zones.marathon, PARAMS.paceWidth.marathon), ctx.zones.marathon) : B.open(); }
  function intervalTarget(ctx) { return ctx.zones ? paceTarget(ctx.zones.interval.fast, ctx.zones.interval.slow) : B.open(); }
  function easyHr(ctx) { return ctx.hr && ctx.hr.easyMax > 61 ? B.hr(60, ctx.hr.easyMax) : B.open(); }
  function recoveryHr(ctx) { return ctx.hr && ctx.hr.recoveryMax > 61 ? B.hr(60, ctx.hr.recoveryMax) : easyHr(ctx); }

  // ---------------------------------------------------------------- session builders

  const labelCache = { cs: Object.create(null), en: Object.create(null) };
  function L(ctx, key) {
    const cache = labelCache[ctx.locale] || labelCache.cs;
    if (!(key in cache)) cache[key] = t('step.' + key, null, ctx.locale);
    return cache[key];
  }
  /** compact (0.9.1): a small week, where the full warm-up would make the fast day longer than the long run: no drills, a 5 min cool-down. */
  function warmupBlock(ctx, extSeconds, compact) {
    const W = PARAMS.warmup;
    return [
      B.step('warmup', B.time(W.jogSeconds + (extSeconds || 0)), B.open(), L(ctx, 'warmup')),
      ...(compact ? [] : [B.step('warmup', B.time(W.drillsSeconds), B.open(), L(ctx, 'drills'))]),
      B.repeat(W.strides, [B.step('active', B.time(W.strideSeconds), B.open(), L(ctx, 'stride')), B.step('recovery', B.time(W.strideJogSeconds), B.open(), L(ctx, 'jog'))])
    ];
  }
  function cooldownStep(ctx, extSeconds, compact) { return B.step('cooldown', B.time((compact ? PARAMS.warmup.cooldownSeconds / 2 : PARAMS.warmup.cooldownSeconds) + (extSeconds || 0)), B.open(), L(ctx, 'cooldown')); }
  function stridesBlock(ctx, n) {
    const S = PARAMS.sessions.strides;
    return B.repeat(n, [B.step('active', B.time(S.seconds), B.open(), L(ctx, 'stride')), B.step('recovery', B.time(S.jogSeconds), B.open(), L(ctx, 'jog'))]);
  }

  /*
   * Each builder: (params, ctx) -> { steps, name params, work: { T, I, R, HM, MP, sub } km, hardSeconds,
   * nameKey?, estimate? }. `params` are the builder inputs and are kept on the Session (soften rebuilds).
   */
  const BUILDERS = {
    easy(p, ctx) {
      const steps = [B.step('active', B.distance(Math.round(p.km * 1000)), easyHr(ctx), L(ctx, 'easy'))];
      if (p.strides) steps.push(stridesBlock(ctx, p.strides));
      return { steps, name: { km: p.km } };
    },
    recovery(p, ctx) { return { steps: [B.step('active', B.time(p.min * 60), recoveryHr(ctx), L(ctx, 'easy'))], name: { min: p.min } }; },
    runWalk(p, ctx) {
      const set = WALK_TO_RUN[p.week][Math.min(p.run, WALK_TO_RUN[p.week].length - 1)];
      const walk = sec => B.step('recovery', B.time(sec), B.open(), L(ctx, 'walk'));
      const run = sec => B.step('active', B.time(sec), B.open(), L(ctx, 'run'));
      const steps = [B.step('warmup', B.time(WALK_SECONDS), B.open(), L(ctx, 'walk'))];
      let runSec = 0, walkSec = 2 * WALK_SECONDS, name, nameKey;
      if (set.uniform) {
        const [r, w, n] = set.uniform;
        steps.push(B.repeat(n, [run(r), walk(w)]), run(set.final));
        runSec = r * n + set.final; walkSec += w * n;
        name = { reps: n + 1, run: shortDuration(r, ctx.locale), walk: shortDuration(w, ctx.locale) };
      } else if (set.seq) {
        const runs = set.seq.filter(x => x[0] === 'r').map(x => x[1]);
        const walks = set.seq.filter(x => x[0] === 'w').map(x => x[1]);
        set.seq.forEach(([k, s]) => steps.push(k === 'r' ? run(s) : walk(s)));
        runSec = sum(runs); walkSec += sum(walks);
        const span = list => {
          const lo = Math.min.apply(null, list), hi = Math.max.apply(null, list);
          if (lo === hi) return shortDuration(lo, ctx.locale);
          const a = shortDuration(lo, ctx.locale), b = shortDuration(hi, ctx.locale);
          return a.endsWith(' min') && b.endsWith(' min') ? a.replace(' min', '') + '–' + b : a + '–' + b;
        };
        name = { reps: runs.length, run: span(runs), walk: span(walks) };
      } else {
        steps.push(run(set.continuous));
        runSec = set.continuous;
        name = { min: set.continuous / 60 };
        nameKey = 'session.runWalk.nameContinuous';
      }
      steps.push(B.step('cooldown', B.time(WALK_SECONDS), B.open(), L(ctx, 'walk')));
      const km = runSec / ctx.easyPace + walkSec / ctx.walkPace;
      return { steps, name, nameKey, estimate: { km, seconds: runSec + walkSec } };
    },
    long(p, ctx) {
      if (isNum(p.min)) {
        return { steps: [B.step('active', B.time(p.min * 60), easyHr(ctx), L(ctx, 'easy'))], name: { duration: Workouts.format.time(p.min * 60) }, nameKey: 'session.long.nameTime' };
      }
      return { steps: [B.step('active', B.distance(Math.round(p.km * 1000)), easyHr(ctx), L(ctx, 'easy'))], name: { km: p.km } };
    },
    longFastFinish(p, ctx) {
      const easyKm = Math.max(1, p.km - p.finishKm);
      return {
        steps: [B.step('active', B.distance(Math.round(easyKm * 1000)), easyHr(ctx), L(ctx, 'easy')),
          B.step('active', B.distance(Math.round(p.finishKm * 1000)), singleTarget(ctx, ctx.zones && ctx.zones.half), L(ctx, 'half'))],
        name: { km: p.km, finish: p.finishKm }, work: { HM: p.finishKm }, hardSeconds: p.finishKm * paceOf(ctx, 'HM')
      };
    },
    longMp(p, ctx) {
      const easyStart = Math.max(1, p.km - p.reps * (p.segKm + 1));
      return {
        steps: [B.step('active', B.distance(Math.round(easyStart * 1000)), easyHr(ctx), L(ctx, 'easy')),
          B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.segKm * 1000)), mpTarget(ctx), L(ctx, 'marathon')),
            B.step('active', B.distance(1000), easyHr(ctx), L(ctx, 'easy'))])],
        name: { km: p.km }, work: { MP: p.reps * p.segKm }, hardSeconds: p.reps * p.segKm * paceOf(ctx, 'MP')
      };
    },
    mediumLong(p, ctx) { return { steps: [B.step('active', B.time(p.min * 60), easyHr(ctx), L(ctx, 'easy'))], name: { min: p.min } }; },
    hillSprints(p, ctx) {
      const H = PARAMS.sessions.hillSprints;
      return {
        steps: [B.step('active', B.distance(Math.round(p.km * 1000)), easyHr(ctx), L(ctx, 'easy')),
          B.repeat(p.reps, [B.step('active', B.time(H.seconds), B.open(), L(ctx, 'hillSprint')), B.step('recovery', B.time(H.walkSeconds), B.open(), L(ctx, 'walk'))])],
        name: { km: p.km }
      };
    },
    hills(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([
          B.repeat(p.reps, [B.step('active', B.distance(p.m), B.open(), L(ctx, 'hill')), B.step('recovery', B.time(Math.max(60, Math.round(p.m * 0.6))), B.open(), L(ctx, 'walk'))]),
          cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, m: p.m }, work: { I: p.reps * p.m / 1000 }, hardSeconds: p.reps * p.m / 1000 * paceOf(ctx, 'I') * 1.15
      };
    },
    fartlek(p, ctx) {
      const reps = Math.max(2, Math.round(p.min / 3));
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([
          B.repeat(reps, [B.step('active', B.time(60), B.open(), L(ctx, 'fast')), B.step('recovery', B.time(120), B.open(), L(ctx, 'jog'))]),
          cooldownStep(ctx, p.extCd, p.compact)]),
        name: { min: p.min }, work: { I: reps * 60 / paceOf(ctx, 'I') }, hardSeconds: reps * 60
      };
    },
    tempo(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.step('active', B.time(p.min * 60), singleTarget(ctx, ctx.zones && ctx.zones.threshold), L(ctx, 'threshold')), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { min: p.min }, work: { T: p.min * 60 / paceOf(ctx, 'T') }, hardSeconds: p.min * 60
      };
    },
    subThreshold(p, ctx) {
      const z = ctx.zones;
      const target = !z ? B.open() : p.km >= 3 ? paceTarget(z.half, z.marathon) : p.km >= 2 ? singleTarget(ctx, z.half) : singleTarget(ctx, z.fifteenK);
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.km * 1000)), target, L(ctx, 'interval')), B.step('rest', B.time(60), B.open(), L(ctx, 'rest'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, km: p.km }, work: { sub: p.reps * p.km }, hardSeconds: p.reps * p.km * paceOf(ctx, 'HM')
      };
    },
    cruise(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.km * 1000)), singleTarget(ctx, ctx.zones && ctx.zones.threshold), L(ctx, 'threshold')), B.step('recovery', B.time(60), B.open(), L(ctx, 'jog'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, km: p.km }, work: { T: p.reps * p.km }, hardSeconds: p.reps * p.km * paceOf(ctx, 'T')
      };
    },
    intervals(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(p.m), intervalTarget(ctx), L(ctx, 'interval')), B.step('recovery', B.time(150), B.open(), L(ctx, 'jog'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, m: p.m }, work: { I: p.reps * p.m / 1000 }, hardSeconds: p.reps * p.m / 1000 * paceOf(ctx, 'I')
      };
    },
    reps(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(p.m), singleTarget(ctx, ctx.zones && ctx.zones.rep), L(ctx, 'interval')), B.step('recovery', B.distance(p.m), B.open(), L(ctx, 'jog'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, m: p.m }, work: { R: p.reps * p.m / 1000 }, hardSeconds: p.reps * p.m / 1000 * paceOf(ctx, 'R')
      };
    },
    tenKPace(p, ctx) {
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.km * 1000)), singleTarget(ctx, ctx.zones && ctx.zones.tenK), L(ctx, 'tenK')), B.step('recovery', B.time(p.km > 1 ? 120 : 90), B.open(), L(ctx, 'jog'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, km: p.km }, work: { T: p.reps * p.km }, hardSeconds: p.reps * p.km * paceOf(ctx, 'tenK')
      };
    },
    halfPace(p, ctx) {
      const target = singleTarget(ctx, ctx.zones && ctx.zones.half);
      const main = p.continuous ? [B.step('active', B.distance(Math.round(p.km * 1000)), target, L(ctx, 'half'))]
        : [B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.km * 1000)), target, L(ctx, 'half')), B.step('recovery', B.time(90), B.open(), L(ctx, 'jog'))])];
      const work = p.continuous ? p.km : p.reps * p.km;
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat(main, [cooldownStep(ctx, p.extCd, p.compact)]),
        name: p.continuous ? { km: p.km } : { reps: p.reps, km: p.km }, nameKey: p.continuous ? 'session.halfPace.nameContinuous' : null,
        work: { HM: work }, hardSeconds: work * paceOf(ctx, 'HM')
      };
    },
    marathonPace(p, ctx) {
      const float = ctx.zones ? paceTarget(pctOfPace(ctx.zones.marathon, PARAMS.paceWidth.marathonFloat) - 10, pctOfPace(ctx.zones.marathon, PARAMS.paceWidth.marathonFloat) + 10) : B.open();
      return {
        steps: warmupBlock(ctx, p.ext, p.compact).concat([B.repeat(p.reps, [B.step('active', B.distance(Math.round(p.km * 1000)), mpTarget(ctx), L(ctx, 'marathon')), B.step('recovery', B.distance(1000), float, L(ctx, 'float'))]), cooldownStep(ctx, p.extCd, p.compact)]),
        name: { reps: p.reps, km: p.km }, work: { MP: p.reps * p.km }, hardSeconds: p.reps * p.km * paceOf(ctx, 'MP')
      };
    },
    pyramid(p, ctx) {
      const z = ctx.zones;
      const easy = km => B.step('active', B.distance(km * 1000), easyHr(ctx), L(ctx, 'easy'));
      return {
        steps: [B.step('warmup', B.distance(4000), easyHr(ctx), L(ctx, 'easy')),
          B.step('active', B.distance(3000), mpTarget(ctx), L(ctx, 'marathon')), easy(1),
          B.step('active', B.distance(2000), singleTarget(ctx, z && z.half), L(ctx, 'half')), easy(1),
          B.step('active', B.distance(1000), singleTarget(ctx, z && z.tenK), L(ctx, 'tenK')), cooldownStep(ctx, p.extCd, p.compact)],
        name: { km: 12 }, work: { MP: 3, HM: 2, T: 1 }, hardSeconds: 3 * paceOf(ctx, 'MP') + 2 * paceOf(ctx, 'HM') + paceOf(ctx, 'tenK')
      };
    },
    timeTrial(p, ctx) {
      // p.short: a 10 min jog and a 5 min cool-down for a runner to whom the full session would be a jump (M1)
      const main = B.step('active', B.distance(PARAMS.test.timeTrialMeters), B.open(), L(ctx, 'allOut'));
      const W = PARAMS.warmup;
      return {
        steps: p.short ? [B.step('warmup', B.time(W.jogSeconds), B.open(), L(ctx, 'warmup')), main, B.step('cooldown', B.time(W.cooldownSeconds / 2), B.open(), L(ctx, 'cooldown'))]
          : warmupBlock(ctx, 0).concat([main, cooldownStep(ctx, 0)]),
        name: {}, hardSeconds: 5 * paceOf(ctx, 'I'), estimateKm: 5
      };
    },
    talkTest(p, ctx) { return { steps: [B.step('active', B.time(PARAMS.test.talkTestSeconds), B.open(), L(ctx, 'conversational'))], name: {} }; },
    tuneUp(p, ctx) { return raceSteps(p, ctx); },
    race(p, ctx) { return raceSteps(p, ctx); }
  };
  function raceSteps(p, ctx) {
    const key = goalKeyOfMeters(p.meters);
    const steps = [];
    if (ctx.level === 'beginner') {
      steps.push(B.step('warmup', B.time(WALK_SECONDS), B.open(), L(ctx, 'walk')));
    } else if (key === '5k' || key === '10k') {
      steps.push(B.step('warmup', B.time(720), B.open(), L(ctx, 'warmup')), B.step('warmup', B.time(240), B.open(), L(ctx, 'drills')),
        B.repeat(5, [B.step('active', B.time(20), B.open(), L(ctx, 'stride')), B.step('recovery', B.time(40), B.open(), L(ctx, 'jog'))]));
    } else if (key === 'half') {
      steps.push(B.step('warmup', B.time(480), B.open(), L(ctx, 'warmup')),
        B.repeat(3, [B.step('active', B.time(20), B.open(), L(ctx, 'stride')), B.step('recovery', B.time(40), B.open(), L(ctx, 'jog'))]));
    }
    steps.push(B.step('active', B.distance(p.meters), B.open(), L(ctx, 'race')));
    return { steps, name: { distance: distanceLabel(p.meters, ctx.locale) }, raceKm: p.meters / 1000, estimateKm: p.meters / 1000 };
  }

  /**
   * buildSession(type, params, ctx, extra) -> Session (contract §4). ctx = makeCtx(...) output; extra
   * carries date, phase, reasons, slot. The workout is a valid VeyvoWorkouts Workout (source 'plan',
   * id = session id); invalid builds throw (they are a planner bug).
   */
  function buildSession(type, params, ctx, extra) {
    const spec = SESSION_TYPES[type];
    if (!spec) throw new TypeError('VeyvoPlanner: unknown session type ' + type);
    const x = isObject(extra) ? extra : {};
    const c = isObject(ctx) && ctx.locale ? ctx : makeCtx(null, null, PARAMS.effortPace.fallback, ctx && ctx.locale);
    const date = isDateKey(x.date) ? x.date : null;
    const id = x.id || (date ? 'plan-' + date : 'plan-next');
    const { built, nameKey, name, description, km, seconds } = sessionParts(type, params || {}, c);
    const workout = { id, name, sport: 'running', source: 'plan', description, steps: cloneSteps(built.steps) };
    if (date) workout.date = date;
    const work = Object.assign({ T: 0, I: 0, R: 0, HM: 0, MP: 0, sub: 0 }, built.work || {});
    Object.keys(work).forEach(k => { work[k] = round2(work[k]); });
    const minutes = seconds / 60;
    const session = {
      id, date, type, runType: spec.runType, key: spec.key, phase: x.phase || null,
      nameKey, params: Object.assign({}, params || {}, { name: Object.assign({}, built.name) }),
      workout,
      plannedKm: round1(km), plannedMinutes: Math.round(minutes), loadAU: Math.round(spec.rpe * minutes),
      reasons: uniqueReasons(x.reasons),
      slot: x.slot || null, weekIndex: isNum(x.weekIndex) ? x.weekIndex : null,
      work, hardMinutes: round1((built.hardSeconds || 0) / 60), raceKm: built.raceKm ? round1(km) : 0,
      locale: c.locale, ctx: c
    };
    if (x.softened) session.softened = x.softened;
    return session;
  }
  /** Each reason code once. */
  function uniqueReasons(list) { const seen = new Set(); return (Array.isArray(list) ? list : []).filter(r => !seen.has(r.code) && seen.add(r.code)); }
  function cloneSteps(steps) {
    return steps.map(s => (s.kind === 'repeat' ? Object.assign({}, s, { steps: cloneSteps(s.steps) }) : Object.assign({}, s, { duration: Object.assign({}, s.duration), target: Object.assign({}, s.target) })));
  }
  // What a session consists of depends only on (type, params, ctx): built once and reused, because a plan is
  // materialized on every change of the app's data. Keyed by the ctx content; the steps are copied on use.
  const partsCache = new Map();
  const ctxKeys = new WeakMap();
  function ctxKey(c) {
    let k = ctxKeys.get(c);
    if (k === undefined) { k = JSON.stringify(c); ctxKeys.set(c, k); }
    return k;
  }
  function cacheOf(c) {
    const k = ctxKey(c);
    let m = partsCache.get(k);
    if (!m) { if (partsCache.size > 24) partsCache.clear(); m = { parts: new Map(), sizes: new Map() }; partsCache.set(k, m); }
    return m;
  }
  function sessionParts(type, params, c) {
    const cache = cacheOf(c).parts;
    const key = type + JSON.stringify(params);
    let out = cache.get(key);
    if (out) return out;
    out = buildParts(type, params, c);
    if (cache.size > 4000) cache.clear();
    cache.set(key, out);
    return out;
  }
  function buildParts(type, params, c) {
    const spec = SESSION_TYPES[type];
    const built = BUILDERS[type](params || {}, c);
    const nameKey = 'planner.' + (built.nameKey || 'session.' + type + '.name');
    const descParts = [t('session.' + type + '.purpose', built.name, c.locale)];
    const compact = !!(params && params.compact);
    // the minutes in the text come from the built steps (a warm-up or cool-down extended by p.ext / p.extCd included)
    const W = PARAMS.warmup;
    const edgeMin = (step, intensity, fallback) => Math.round((step && step.intensity === intensity && step.duration && step.duration.type === 'time' ? step.duration.seconds : fallback) / 60);
    if (spec.family === 'quality') descParts.push(t(compact ? 'desc.warmupShort' : 'desc.warmup', { min: edgeMin(built.steps[0], 'warmup', W.jogSeconds), strides: W.strides }, c.locale));
    const paceStep = firstTargeted(built.steps, 'pace');
    if (paceStep) descParts.push(t('desc.pace', { fast: Workouts.format.pace(paceStep.target.fastSecPerKm), slow: Workouts.format.pace(paceStep.target.slowSecPerKm) }, c.locale));
    else if (c.zones && (spec.family === 'easy' || spec.family === 'long') && type !== 'runWalk') {
      descParts.push(t('desc.pace', { fast: Workouts.format.pace(c.zones.easy.fast), slow: Workouts.format.pace(c.zones.easy.slow) }, c.locale));
    }
    if (c.hr && (spec.family === 'easy' || spec.family === 'long') && type !== 'runWalk') {
      descParts.push(t('desc.hrCap', { bpm: Math.round(type === 'recovery' && isNum(c.hr.recoveryMax) ? c.hr.recoveryMax : c.hr.easyMax) }, c.locale));
    }
    if (type === 'runWalk' || type === 'talkTest') descParts.push(t('desc.talk', null, c.locale));
    if (spec.family === 'quality') { descParts.push(t(compact ? 'desc.cooldownShort' : 'desc.cooldown', { min: edgeMin(built.steps[built.steps.length - 1], 'cooldown', compact ? W.cooldownSeconds / 2 : W.cooldownSeconds) }, c.locale)); if (['intervals', 'reps', 'tenKPace', 'cruise', 'hills'].includes(type)) descParts.push(t('desc.stopRule', null, c.locale)); }
    if (type === 'easy' && params && params.strides) descParts.push(t('desc.strides', { n: params.strides }, c.locale));
    const name = t((built.nameKey || 'session.' + type + '.name'), built.name, c.locale);
    const description = descParts.join(' ');
    const check = Workouts.validate({ id: 'plan-next', name, sport: 'running', source: 'plan', description, steps: built.steps });
    if (!check.ok) {
      const error = new Error('VeyvoPlanner built an invalid workout (' + type + '): ' + check.errors.map(e => e.code + '@' + e.path).join(', '));
      error.code = 'planner_workout_invalid';
      throw error;
    }
    const { km, seconds } = estimateBuilt(type, params, built, c);
    return { built, nameKey, name, description, km, seconds };
  }
  /** Planning estimate (same rules as VeyvoWorkouts.estimate: pace steps at mid-range, others at the easy pace). */
  function estimateBuilt(type, params, built, c) {
    if (built.estimate) return { km: built.estimate.km, seconds: built.estimate.seconds };
    let m = 0, sec = 0;
    const one = (s, times) => {
      if (s.duration.type === 'open') return;
      const pace = s.target.type === 'pace' ? (s.target.fastSecPerKm + s.target.slowSecPerKm) / 2 : c.easyPace;
      if (s.duration.type === 'time') { sec += s.duration.seconds * times; m += s.duration.seconds / pace * 1000 * times; }
      else { m += s.duration.meters * times; sec += s.duration.meters / 1000 * pace * times; }
    };
    built.steps.forEach(s => { if (s.kind === 'repeat') s.steps.forEach(x => one(x, s.count)); else one(s, 1); });
    if (type === 'timeTrial') sec = sec - 5 * c.easyPace + built.hardSeconds;
    if (type === 'race' || type === 'tuneUp') {
      const racePace = c.racePace && c.racePace[params.meters] ? c.racePace[params.meters] : c.easyPace * 0.9;
      sec = sec - built.raceKm * c.easyPace + built.raceKm * racePace;
    }
    return { km: m / 1000, seconds: sec };
  }
  /** Size of a session without building the Workout (fast path for the weekly sizing). */
  function measure(type, params, c) {
    const cache = cacheOf(c).sizes, key = type + JSON.stringify(params || {});
    let size = cache.get(key);
    if (!size) {
      const built = BUILDERS[type](params || {}, c);
      const e = estimateBuilt(type, params || {}, built, c);
      const raceKm = built.raceKm ? round1(e.km) : 0;     // a race session (with its warm-up) is not training volume (R3)
      size = { km: round1(e.km) - raceKm, min: Math.round(e.seconds / 60), hard: round1((built.hardSeconds || 0) / 60), raceKm };
      if (cache.size > 8000) cache.clear();
      cache.set(key, size);
    }
    return Object.assign({}, size);
  }
  function firstTargeted(steps, type) {
    for (const s of steps) {
      if (s.kind === 'repeat') { for (const inner of s.steps) if (inner.target.type === type) return inner; }
      else if (s.target.type === type) return s;
    }
    return null;
  }

  // ---------------------------------------------------------------- quality sizing

  /**
   * floorKm: the week size the T and I caps count at least (default qualityCap.minWeekKm, D4); a build week of a plan with
   * paces counts more (qualityFloorKm, the week's `qualityFloorKm` in the Materialized).
   */
  function capsFor(weekKm, floorKm) {
    const Q = PARAMS.qualityCap;
    const W0 = Math.max(isNum(weekKm) ? weekKm : 0, Q.minWeekKm);
    // (the floor lifts the VO2max and threshold caps only; R and the race-pace caps keep the 30 km of D4)
    const W = Math.max(W0, isNum(floorKm) ? Math.min(floorKm, Q.progress.maxWeekKm) : 0);
    return { T: Q.T * W, I: Math.min(Q.I.km, Q.I.share * W), R: Math.min(Q.R.km, Q.R.share * W0), HM: Q.HM * W0, MP: Q.MP * W0, sub: Q.sub * W0 };
  }
  /** The week size the quality caps count at least in a build week: + stepKm per earlier build week of the build and specific phases. */
  function qualityFloorKm(pq) {
    const Q = PARAMS.qualityCap;
    return Math.min(Q.progress.maxWeekKm, Q.minWeekKm + Q.progress.stepKm * Math.max(0, pq));
  }
  /**
   * The most work of `len` x reps (at least minReps, at most maxReps) within cap, from the rep lengths up to the one of
   * the progression (`lengths` ascending); ties: the longer reps. Null when none fits.
   */
  function fillReps(lengths, upTo, cap, minReps, maxReps) {
    let best = null;
    for (const len of lengths) {
      if (len > upTo + 1e-9) break;
      const reps = Math.min(maxReps, Math.floor(cap / len + 1e-9));
      if (reps >= minReps && (!best || reps * len >= best.reps * best.len - 1e-9)) best = { reps, len };
    }
    return best;
  }
  /** Main-set params for a quality type at progression p (0-based) within the week's caps, or null. */
  function sizeQuality(type, p, caps, ctx, weekKm) {
    const pick = (list, fits) => { for (let i = Math.min(p, list.length - 1); i >= 0; i--) if (fits(list[i])) return list[i]; return null; };
    switch (type) {
      case 'intervals': {
        // (coaching review: a shorter rep before 400 m reps when the rep of the progression gives fewer than three)
        const v = fillReps([0.8, 1], [0.8, 0.8, 1, 1][Math.min(p, 3)], caps.I, 3, 6);
        if (v) return { reps: v.reps, m: Math.round(v.len * 1000) };
        const reps = Math.min(8, Math.floor(caps.I / 0.4 + 1e-9));
        return reps >= 3 ? { reps, m: 400 } : null;
      }
      case 'reps': {
        let m = [200, 200, 300, 400][Math.min(p, 3)];
        let reps = Math.min(12, Math.floor(caps.R / (m / 1000) + 1e-9));
        if (reps < 6) { m = 200; reps = Math.min(12, Math.floor(caps.R / 0.2 + 1e-9)); }
        return reps >= 4 ? { reps, m } : null;
      }
      case 'tempo': {
        // (coaching review: whole minutes up to the cap; 5 min steps rounded a 3 km cap down to 10 min)
        const maxMin = Math.floor(caps.T * paceOf(ctx, 'T') / 60 + 1e-9);
        const min = Math.min([15, 20, 25, 30, 35, 40][Math.min(p, 5)], maxMin);
        return min >= 10 ? { min } : null;
      }
      case 'cruise': {
        const v = fillReps([1, 1.5, 2], p < 2 ? 1 : p < 4 ? 1.5 : 2, caps.T, 3, 6);
        if (v) return { reps: v.reps, km: v.len };
        const reps = Math.min(6, Math.floor(caps.T + 1e-9));
        return reps >= 2 ? { reps, km: 1 } : null;
      }
      case 'tenKPace': {
        const v = pick([[5, 1], [6, 1], [4, 1.5], [3, 2], [4, 2]], x => x[0] * x[1] <= caps.T + 1e-9);
        if (v) return { reps: v[0], km: v[1] };
        const reps = Math.floor(caps.T + 1e-9);
        return reps >= 2 ? { reps, km: 1 } : null;
      }
      case 'halfPace': {
        const v = pick([{ reps: 3, km: 1 }, { reps: 4, km: 1 }, { reps: 3, km: 2 }, { km: 5, continuous: true }, { reps: 3, km: 3 }],
          x => (x.continuous ? x.km : x.reps * x.km) <= caps.HM + 1e-9);
        return v ? Object.assign({}, v) : null;
      }
      case 'marathonPace': {
        const v = pick([[2, 3], [2, 4], [2, 5], [3, 4], [3, 5], [4, 5]], x => x[0] * x[1] <= caps.MP + 1e-9);
        return v ? { reps: v[0], km: v[1] } : null;
      }
      case 'subThreshold': {
        const variants = [{ reps: p >= 3 ? 10 : 8, km: 1 }, { reps: 5, km: 2 }, { reps: 3, km: 3 }];
        const v = variants[p % 3];
        let reps = Math.min(v.reps, Math.floor(caps.sub / v.km + 1e-9));
        if (reps >= (v.km === 1 ? 4 : 2)) return { reps, km: v.km };
        reps = Math.min(10, Math.floor(caps.sub + 1e-9));
        return reps >= 3 ? { reps, km: 1 } : null;
      }
      case 'fartlek': {
        let min = [16, 20, 24][Math.min(p, 2)];
        while (min >= 9 && Math.round(min / 3) * 60 / paceOf(ctx, 'I') > caps.I + 1e-9) min -= 3;
        return min >= 9 ? { min } : null;
      }
      case 'hills': {
        const v = pick([[6, 200], [8, 200], [8, 250], [6, 300]], x => x[0] * x[1] / 1000 <= caps.I + 1e-9);
        return v ? { reps: v[0], m: v[1] } : null;
      }
      case 'pyramid':
        return weekKm >= PARAMS.sessions.pyramidMinWeekKm && caps.MP >= 3 && caps.HM >= 2 && caps.T >= 1 ? {} : null;
      default: return null;
    }
  }
  /** Smaller version of a quality main set (one step down), or null when it cannot shrink. */
  function shrinkQuality(type, params) {
    const p = Object.assign({}, params);
    if (isNum(p.ext) && p.ext > 0) { p.ext = 0; p.extCd = 0; return p; }
    if (type === 'tempo' || type === 'fartlek') { p.min -= type === 'tempo' ? 5 : 3; return p.min >= (type === 'tempo' ? 10 : 9) ? p : null; }
    if (type === 'longFastFinish') { p.finishKm -= 1; return p.finishKm >= 2 ? p : null; }
    if (type === 'longMp') { p.reps -= 1; return p.reps >= 1 ? p : null; }
    if (type === 'halfPace' && p.continuous) { p.km -= 1; return p.km >= 3 ? p : null; }
    if (type === 'hills' && p.reps <= 4) return null;
    if (isNum(p.reps) && p.reps > 2) { p.reps -= 1; return p; }
    // at two reps: shorter reps before the session is dropped
    if (isNum(p.km) && p.km > 1) { p.km = p.km >= 2 ? p.km - 1 : 1; return p; }
    if (isNum(p.m) && p.m > 400) { p.m -= 200; return p; }
    return null;
  }

  // ---------------------------------------------------------------- long-run caps

  function longCaps(goalKey, novice, longPace, marathonSlow, habitKm) {
    const LR = PARAMS.longRun;
    const kmFromMin = min => min * 60 / longPace;
    // M10: the long run a runner already does every week is kept
    const keep = cap => {
      if (novice || !isNum(habitKm) || goalKey === 'marathon') return cap;
      const km = floor05(Math.min(habitKm, kmFromMin(LR.habitMinutes), LR.habitKm[goalKey] || Infinity));
      return km > cap.km ? Object.assign({}, cap, { km, minutes: Math.max(cap.minutes, Math.ceil(km * longPace / 60)) }) : cap;
    };
    if (goalKey === '5k' || goalKey === '10k') return keep({ km: floor05(kmFromMin(LR.capMinutes[goalKey])), minutes: LR.capMinutes[goalKey] });
    if (goalKey === 'half') return keep({ km: floor05(Math.min(novice ? LR.half.noviceKm : LR.half.km, kmFromMin(LR.half.minutes))), minutes: LR.half.minutes });
    if (goalKey === 'marathon') return { km: floor05(Math.min(LR.marathon.km, kmFromMin(LR.marathon.minutes))), minutes: LR.marathon.minutes, timeBased: !!marathonSlow };
    // fitness: the 10 km cap (rolling base/build blocks)
    return keep({ km: floor05(kmFromMin(LR.capMinutes['10k'])), minutes: LR.capMinutes['10k'] });
  }

  // ---------------------------------------------------------------- generate (skeleton)

  function cadenceOf(level, injury) { return level === 'beginner' || injury === true ? PARAMS.recoveryWeek.everyCautious : PARAMS.recoveryWeek.every; }

  function phaseCounts(middle) {
    const S = PARAMS.phaseSplit;
    if (middle <= 0) return { base: 0, build: 0, specific: 0 };
    if (middle <= S.baseMin) return { base: middle, build: 0, specific: 0 };
    const total = S.base + S.build + S.specific;
    let base = Math.max(S.baseMin, Math.round(middle * S.base / total));
    let build = Math.round((middle - base) * S.build / (S.build + S.specific));
    let specific = middle - base - build;
    return { base, build, specific };
  }

  /** Weekly km the runner's days can hold: easy runs up to 70 min and one long run (no hours declared). */
  function capacityKm(daysPerWeek, easyPace, longKm, easyMinutes) {
    return Math.max(0, daysPerWeek - 1) * (easyMinutes || PARAMS.sessions.easyMaxMinutes) * 60 / easyPace + longKm;
  }
  /** The longest easy run in minutes: 70, or what the runner's logged volume already needs on these days (M10). */
  function easyMaxFor(habit, daysPerWeek, easyPace, longCapKm) {
    const S = PARAMS.sessions;
    if (!isObject(habit) || !isNum(habit.weeklyKm) || daysPerWeek < 2) return S.easyMaxMinutes;
    const long = Math.min(longCapKm, isNum(habit.longKm) ? habit.longKm : longCapKm);
    const need = (habit.weeklyKm - long) / (daysPerWeek - 1) * easyPace / 60 * 1.05;
    return clamp(Math.ceil(need), S.easyMaxMinutes, S.easyMaxHabitMinutes);
  }

  /**
   * Builds the stored skeleton weeks. Returns { weeks, tuneUpIndex, bridgeWeeks, walkWeeks, reachableKm
   * (longest planned training run) }. A race on Monday-Wednesday gets one more taper week, because its race
   * week holds at most two days before the race (M5).
   */
  function skeleton(o) {
    const N = o.weeks;
    const key = o.goalKey;
    const out = [];
    const isFitness = key === 'fitness';
    const earlyRace = !isFitness && isDateKey(o.raceDate) && weekdayOf(o.raceDate) <= 2;
    const taperFactors = isFitness ? [] : PARAMS.taper[key].concat(earlyRace ? PARAMS.taper[key].slice(-1) : []);
    let taperN = isFitness ? 0 : Math.min(taperFactors.length, Math.max(1, N - 1));
    if (!isFitness && N <= 1) taperN = 1;
    let rest = N - taperN;
    const w2r = o.level === 'beginner' ? Math.min(walkWeeks(o.days), rest) : 0;
    rest -= w2r;
    const bridge = o.lowBase ? Math.min(BRIDGE_WEEKS, Math.max(0, rest - 6)) : 0;
    rest -= bridge;
    const phases = [];
    for (let i = 0; i < w2r; i++) phases.push('walkToRun');
    for (let i = 0; i < bridge; i++) phases.push('bridge');
    if (isFitness) {
      for (let i = 0; i < rest; i++) phases.push(i < PARAMS.fitness.blockWeeks ? 'base' : 'build');
    } else {
      const c = phaseCounts(rest);
      for (let i = 0; i < c.base; i++) phases.push('base');
      for (let i = 0; i < c.build; i++) phases.push('build');
      for (let i = 0; i < c.specific; i++) phases.push('specific');
      for (let i = 0; i < taperN - 1; i++) phases.push('taper');
      phases.push('race');
    }
    // kinds: recovery cadence after walkToRun (R8); fitness: 4-week blocks (3 + 1)
    const kinds = phases.map(ph => (ph === 'taper' ? 'taper' : ph === 'race' ? 'race' : 'build'));
    let tuneUpIndex = -1;
    if (!isFitness && o.tuneUp && PARAMS.tuneUp[key]) {
      const idx = N - 1 - PARAMS.tuneUp[key].weeksBefore;
      if (idx >= 0 && ['base', 'build', 'specific'].includes(phases[idx])) tuneUpIndex = idx;
    }
    const cadence = o.cadence;
    let counter = 0;
    for (let i = 0; i < N; i++) {
      if (phases[i] === 'walkToRun' || kinds[i] !== 'build') continue;
      counter += 1;
      const block = isFitness ? PARAMS.fitness.blockWeeks : cadence;
      if (i === tuneUpIndex) { counter = 0; continue; }       // the tune-up week (less volume, easy days after it) is the recovery week (M9)
      if (counter % block === 0) {
        if (i + 1 === tuneUpIndex) continue;                  // it would stand right before the tune-up: the tune-up week takes its place
        kinds[i] = 'recovery';
        counter = 0;
      }
    }
    // volume: the peak fits the runner's hours and what the running days can hold (never below the start)
    const G = PARAMS.weeklyGrowth;
    const v0 = Math.max(isNum(o.startKm) ? Math.min(5, Math.max(3, o.startKm)) : 5, o.startKm || 0);
    const peakMin = G.peakMinKm[key] || 0;
    let peak = o.noGrowth ? v0 : Math.max(v0 * (isFitness ? G.fitnessPeakFactor : G.peakFactor), peakMin);
    if (isNum(o.hoursCapKm)) peak = Math.min(peak, Math.max(v0, o.hoursCapKm));
    if (isNum(o.capacityKm)) peak = Math.min(peak, Math.max(v0, o.capacityKm));
    const buildCount = kinds.filter((k, i) => k === 'build' && phases[i] !== 'walkToRun').length;
    const step = Math.max(0.5, round05(Math.max(v0 * G.skeletonStep, (peak - v0) / Math.max(1, buildCount - 1))));
    const caps = o.longCaps;
    let prevBuild = null, prevLong = null, peakPlanned = 0, peakLong = 0, taperSeen = 0;
    for (let i = 0; i < N; i++) {
      const week = { start: addDays(o.startDate, 7 * i), phase: phases[i], kind: kinds[i], plannedKm: null, plannedLongKm: null };
      if (phases[i] === 'walkToRun') { out.push(week); continue; }
      if (kinds[i] === 'build') {
        const km = prevBuild === null ? v0 : Math.min(peak, prevBuild + step, Math.max(prevBuild * G.factor, prevBuild + G.minStepKm));
        prevBuild = Math.max(prevBuild || 0, km);
        week.plannedKm = round05(km);
        peakPlanned = Math.max(peakPlanned, week.plannedKm);
        let long = prevLong === null ? o.startLongKm : Math.min(prevLong * PARAMS.longRun.recentFactor, prevLong + (key === 'half' || key === 'marathon' ? PARAMS.longRun.growthKmLong : PARAMS.longRun.growthKm));
        long = Math.min(long, caps.km, shareCapKm(o.runsPerWeek, km, key, N - 1 - i, phases[i], o.habit));
        prevLong = Math.max(prevLong || 0, long);
        if (i === tuneUpIndex) {
          week.tuneUp = true;
          week.plannedKm = round05(Math.max(km * 0.5, km - PARAMS.tuneUp[key].meters / 1000));
          week.plannedLongKm = null;
        } else {
          week.plannedLongKm = Math.min(week.plannedKm, Math.max(Math.min(PARAMS.longRun.minKm, week.plannedKm), niceFloor(long)));
          peakLong = Math.max(peakLong, week.plannedLongKm);
        }
      } else if (kinds[i] === 'recovery') {
        week.plannedKm = round05(PARAMS.recoveryWeek.factor * (prevBuild || v0));
        week.plannedLongKm = Math.min(week.plannedKm, niceFloor(Math.max(PARAMS.longRun.minKm, PARAMS.longRun.recoveryFactor * (prevLong || o.startLongKm))));
      } else {
        const f = taperFactors[taperFactors.length - taperN + taperSeen];
        taperSeen += 1;
        week.plannedKm = round05(f * (peakPlanned || v0));
        week.plannedLongKm = kinds[i] === 'race' ? null : Math.min(week.plannedKm, niceFloor(Math.max(PARAMS.longRun.minKm, f * (peakLong || o.startLongKm))));
      }
      out.push(week);
    }
    return { weeks: out, tuneUpIndex, bridgeWeeks: bridge, walkWeeks: w2r, reachableKm: peakLong };
  }
  /** Longest run allowed as a share of the week (longShare): by runs a week, wider in the specific phase (M11). */
  function shareCapKm(runsPerWeek, weekKm, goalKey, weeksToRace, phase, habit) {
    const S = PARAMS.longShare;
    if (!isNum(weekKm)) return Infinity;
    if (weekKm < 10) runsPerWeek = Math.min(runsPerWeek, 3);          // a tiny week is run in a few runs, whatever days are offered
    if (runsPerWeek < S.minRuns) return (S.byRuns[Math.max(1, runsPerWeek)] || 1) * weekKm;
    let share = S.share;
    if (phase === 'specific' && S.specific[goalKey]) share = S.specific[goalKey];
    else if (goalKey === 'marathon' && weeksToRace < S.marathon.lastWeeks && weekKm >= S.marathon.minWeeklyKm) share = S.marathon.share;
    else if (phase === 'build' && S.build[goalKey]) share = S.build[goalKey];
    // (a small week is run in a few runs whatever days are offered: its long run may reach smallKm, as with three runs a week)
    return Math.max(share, Math.min(S.byRuns[3], S.smallKm / weekKm), isNum(habit) ? Math.min(S.habitMax, habit) : 0) * weekKm;
  }
  /** The long-run share of the week the runner ran before the plan (plan inputs), or null. */
  function habitShare(longestKm, weeklyKm) { return isNum(longestKm) && isNum(weeklyKm) && weeklyKm >= 10 ? longestKm / weeklyKm : null; }

  /**
   * First runner day in [from, to] that is not within 2 days after a hard run (a key session type or
   * effort >= 8, D10); falls back to the first runner day in the window.
   */
  function findTestDate(o) {
    const T = PARAMS.test;
    const days = o.days;
    const runs = (o.runs || []).filter(validRun);
    const hardOn = new Set(runs.filter(isHardRun).map(runDate));
    let fallback = null;
    for (let d = o.from; d <= o.to; d = addDays(d, 1)) {
      if (o.notBefore && d < o.notBefore) continue;
      if (!days.includes(weekdayOf(d))) continue;
      if (typeof o.blocked === 'function' && o.blocked(d)) continue;
      if (!fallback) fallback = d;
      let ok = true;
      for (let g = 1; g <= T.gapAfterHardDays; g++) if (hardOn.has(addDays(d, -g))) ok = false;
      if (ok) return { date: d, gapOk: true };
    }
    return fallback ? { date: fallback, gapOk: false } : null;
  }

  /**
   * testWindow(today) -> { from, to, startDate }: the days a first test may take (contract §5.2 `test`):
   * from tomorrow, within 14 days and no later than the Sunday of plan week 1 (the plan starts on the
   * Monday after today), so the paces are known before the first full week of quality ends.
   */
  function testWindow(today, planStart) {
    if (!isDateKey(today)) throw new TypeError("VeyvoPlanner.testWindow: today must be 'YYYY-MM-DD'");
    const startDate = isDateKey(planStart) ? planStart : addDays(mondayOf(today), 7);
    const from = [addDays(today, PARAMS.test.minDaysAhead), addDays(startDate, -PARAMS.test.maxDaysBeforeStart)].sort()[1];
    const to = [addDays(today, Math.max(PARAMS.test.windowDays, isDateKey(planStart) ? daysBetween(today, planStart) + 6 : 0)), addDays(startDate, 6)].sort()[0];
    return { from, to, startDate };
  }

  /** Whether two of the running days are at least two days apart (also across the week end). */
  function spreadDays(days) {
    for (const a of days) for (const b of days) if (a !== b && circ(a, b) >= 2) return true;
    return false;
  }
  /** Kilometres the time-trial session covers with its warm-up and cool-down (short: 10 + 5 minutes). */
  function timeTrialKm(ctx, short) { return measure('timeTrial', short ? { short: true } : {}, ctx).km; }
  /**
   * M1: the time trial this runner can run: {} (full session), { short: true }, or null. Never farther all-out than the
   * longest recent run; the whole session at most 1.3 x it and at most 60 % of the week.
   */
  function timeTrialParams(longestKm, weekKm, ctx) {
    const T = PARAMS.test;
    if (!isNum(longestKm) || longestKm + 1e-9 < T.timeTrialMeters / 1000) return null;
    const ok = km => km <= T.maxVsLongest * longestKm + 0.05 && (!isNum(weekKm) || km <= T.maxWeekShare * weekKm + 0.05);
    return ok(timeTrialKm(ctx, false)) ? {} : ok(timeTrialKm(ctx, true)) ? { short: true } : null;
  }
  function timeTrialFits(longestKm, weekKm, ctx) { return timeTrialParams(longestKm, weekKm, ctx) !== null; }

  /**
   * generate({ profile, intake, safety, runs, today, assessment, previous?, testDate?, testKind?, singles?, recoveryLogs?, dismissed? })
   *   -> { ok, plan, warnings, errors }
   * The plan is the object to store (contract §7.1). warnings / errors: [{ code, params }].
   * The runner's choices from plan setup (contract §4.1):
   *   testDate  'YYYY-MM-DD' the chosen first-test day; used when a test is due and the day lies in
   *             testWindow(today) and not within 10 days before the race; otherwise the planner's own pick and
   *             the warning 'testDateIgnored'.
   *   testKind  'talkTest' turns a due time trial into a talk test; never the other way round (a time
   *             trial needs cleared screening and enough running, M1).
   *   singles   the "singles" switch; falls back to intake.singles, then to previous.inputs.singles.
   *   previous  the stored plan being replaced (training.plan): weeklyHours and singles that Settings
   *             edited on plan.inputs carry over when the intake has none; or, without a plan, the last history
   *             entry (goal and test only): its race (raced) and its test day (attempted) are remembered.
   * singles only count in the 5-8.5 h family.
   *
   * errors 'raceUnsafe' (C5): the race is refused when the weeks before it do not hold walk-to-run + taper (and
   * the bridge of a failed volume gate), or when the longest run the plan can reach is under
   * longRun.raceShareMin of the race. params: { weeks, neededWeeks, reachableKm, neededKm, raceKm,
   * earliestRaceDate | null, alternatives: [goal keys that work by that date, then 'fitness'] }.
   */
  function generate(input) {
    const inp = isObject(input) ? input : {};
    const today = inp.today;
    const warnings = [], errors = [];
    const warn = (code, params) => { if (!warnings.some(w => w.code === code)) warnings.push({ code, params: params || {} }); };
    if (!isDateKey(today)) return { ok: false, plan: null, warnings, errors: [{ code: 'noToday', params: {} }] };
    const profile = isObject(inp.profile) ? inp.profile : {};
    const prevInputs = isObject(inp.previous) && isObject(inp.previous.inputs) ? inp.previous.inputs : {};
    const intake = Object.assign({}, isObject(inp.intake) ? inp.intake : {});
    if (!HOURS_FAMILIES.includes(intake.weeklyHours) && HOURS_FAMILIES.includes(prevInputs.weeklyHours)) intake.weeklyHours = prevInputs.weeklyHours;
    const singlesChoice = typeof inp.singles === 'boolean' ? inp.singles : typeof intake.singles === 'boolean' ? intake.singles : prevInputs.singles === true;
    intake.singles = singlesChoice && intake.weeklyHours === '5to8';
    const runs = Array.isArray(inp.runs) ? countable(inp.runs).filter(r => runDate(r) < today) : [];
    const days = validDays(profile.days);
    const refuse = (code, params) => ({ ok: false, plan: null, warnings, errors: [{ code, params: params || {} }] });
    if (!days.length) return refuse('noDays');
    // the app is for adults: a known birth year under 18 gets no plan (unknown: fine)
    const age = Number.isInteger(profile.birthYear) && profile.birthYear > 1900 ? Number(today.slice(0, 4)) - profile.birthYear : null;
    if (age !== null && age < PARAMS.age.min) return refuse('ageMin', { min: PARAMS.age.min, n: PARAMS.age.min, age });
    const assessment = isObject(inp.assessment) ? inp.assessment : Fit().assess({ runs, profile, training: { intake, safety: inp.safety, fitness: [] }, today });
    const goal = goalOf(profile);
    const key = goal.key;
    const level = intake.level === 'beginner' ? 'beginner' : 'runner';
    if (level === 'beginner' && days.length < 2) return refuse('beginnerDays', { days: days.length });
    // M11: enough running days for the distance
    const needDays = k => PARAMS.minDays[k] || 1;
    if (days.length < needDays(key)) {
      return refuse('minDays', { goal: key, need: needDays(key), n: needDays(key), days: days.length,
        alternatives: RACE_GOALS.slice(0, RACE_GOALS.indexOf(key)).reverse().filter(k => days.length >= needDays(k)).concat(['fitness']) });
    }
    // M6: a serious "yes" (heart, chest pain, fainting, a doctor's limit, pregnancy, illness now) until a doctor confirmed it
    const doctor = doctorState(inp.safety, today);
    if (doctor && (key === 'half' || key === 'marathon')) return refuse('doctorFirst', { answers: doctor.answers, alternatives: ['10k', '5k', 'fitness'] });

    // what was declared counts for 30 days, and only with its date (B1); an open break in the log is never declared away
    const declaredOn = field => { const at = intake[field + 'At'] || intake.at; return isDateKey(at) ? daysBetween(at, today) : null; };
    const freshDeclared = field => { const n = declaredOn(field); return n !== null && n >= -1 && n <= PARAMS.longRun.recentDays; };
    const brk = currentBreak(runs, today);
    const weekly = isObject(assessment.weeklyKm) ? assessment.weeklyKm : { km: intake.weeklyKm, source: 'declared' };
    let weeklyKm = isNum(weekly.km) ? weekly.km : isNum(intake.weeklyKm) ? intake.weeklyKm : 0;
    if (weekly.source === 'declared' && !freshDeclared('weeklyKm')) {
      const four = addDays(mondayOf(today), -28);
      weeklyKm = sum(runs.filter(r => runDate(r) >= four && runDate(r) < mondayOf(today)).map(runKm)) / 4;
    }
    // 0.9 (owner): while the log is shorter than four weeks, what the last runs show counts at least: the km of the
    // last 7 days, and the longest easy run of 14 days (effort, heart rate, feel) x the running days (PARAMS.fromRuns).
    // One logged 8 km run at ease must not leave a declared 0 or 10 km a week.
    let fromRunsKm = 0, easyRunKm = 0;
    if (weekly.source !== 'log' && level === 'runner' && !currentBreak(runs, today)) {
      const F = PARAMS.fromRuns;
      const hrCap = isObject(assessment.zones) && isObject(assessment.zones.hr) ? assessment.zones.hr.easyMax
        : isObject(assessment.hr) && isObject(assessment.hr.caps) ? assessment.hr.caps.easyMax : null;
      // (a run of today counts here too: it was logged before the plan, and shows what one run can hold)
      const seen = Array.isArray(inp.runs) ? countable(inp.runs).filter(r => runDate(r) <= today) : [];
      const last7 = sum(seen.filter(r => runDate(r) > addDays(today, -7)).map(runKm));
      const easy = seen.filter(r => runDate(r) >= addDays(today, -F.days) && !Fit().isLongRace(r) && r.completion !== 'partial'
        && !(isNum(r.effort) && r.effort > F.maxEffort) && ['light', 'easy', null].includes(runStrain(r, null, isNum(hrCap) ? hrCap : null)));
      easyRunKm = longestOf(easy);
      fromRunsKm = Math.max(last7, easyRunKm * (1 + F.perDay * (Math.min(days.length, F.maxDays) - 1)));
      if (fromRunsKm > weeklyKm + 0.05) {
        warn('fromRuns', { km: round1(fromRunsKm), declared: round1(weeklyKm) });
        weeklyKm = fromRunsKm;
      } else fromRunsKm = 0;
    }
    // While the log is too short to give the weekly km (declared source), the declared longest run of the
    // last month counts like the declared km: one logged 5 km test must not turn a 14 km runner into a 5 km one.
    let loggedLongest = isObject(assessment.longest30) && isNum(assessment.longest30.km) ? assessment.longest30 : null;
    // (0.9.1 review: the runs that lifted the weekly km, today's too, show the longest run as well)
    if (fromRunsKm > 0 && easyRunKm > (loggedLongest ? loggedLongest.km : 0)) loggedLongest = { km: easyRunKm, seconds: null };
    const openBreak = !!brk && brk.days <= PARAMS.breakLadder.openMaxDays;
    const declaredFresh = isNum(intake.longestKm) && freshDeclared('longestKm') && !openBreak;
    const declaredCounts = declaredFresh && (!loggedLongest || weekly.source === 'declared' && intake.longestKm > loggedLongest.km);
    let longest30 = declaredCounts ? { km: intake.longestKm, seconds: null } : loggedLongest;
    // 0.9 (owner): km a week but no longest run (none logged in 30 days, none declared): the long run of such a week, not
    // the 3 km of an empty history - 25 km a week must not become an 8 km plan
    let longestEstimated = false;
    if (!longest30 && level === 'runner' && weeklyKm > 0 && !openBreak && !currentBreak(runs, today)) {
      const F = PARAMS.fromRuns;
      const km = Math.min(weeklyKm, Math.max(PARAMS.longRun.minKm, weeklyKm * (days.length <= 2 ? F.longShareFew : F.longShare)));
      longest30 = { km: Math.floor(km * 2 + 1e-9) / 2, seconds: null };
      longestEstimated = true;
    }
    // B1 / M3: after a break the long run starts from the ladder, and grows from what was run since the return
    let breakLongKm = null, breakBaseKm = 0;
    if (brk && (openBreak || !declaredCounts) && brk.days <= 365) {
      // (the weeks of the break dilute the typical week: the ladder starts from the level before it, as in a plan)
      const levelTo = day => {
        const weekOf = i => { const from = addDays(mondayOf(day), -7 * i); return sum(runs.filter(r => runDate(r) >= from && runDate(r) <= addDays(from, 6)).map(runKm)); };
        const top = [0, 1, 2, 3].map(weekOf).sort((a, b) => b - a).slice(0, PARAMS.weeklyGrowth.levelBest);
        return sum(top) / top.length;
      };
      // (a single run between two breaks is no level: the first break's return level counts)
      const earlier = planBreaks(runs, today, today).filter(x => x.lastRun < brk.lastRun && daysBetween(x.returnDate, brk.lastRun) < 7 * PARAMS.breakLadder.levelWeeks).pop() || null;
      breakBaseKm = brk.step.factor * Math.max(levelTo(brk.lastRun), earlier ? earlier.step.factor * levelTo(earlier.lastRun) : 0);
      const pre = longestOf(runs.filter(r => runDate(r) <= brk.lastRun && runDate(r) >= addDays(brk.lastRun, -PARAMS.longRun.recentDays)));
      const since = longestOf(runs.filter(r => runDate(r) >= brk.returnDate));
      breakLongKm = Math.max(brk.step.longFactor * pre, since);
    }
    const habit = weekly.source === 'log' && level === 'runner' ? { weeklyKm: round1(weeklyKm), longKm: habitLong(runs, today) } : null;
    const g = gates({ goal, intake: { level }, weeklyKm, longest30, days });
    g.failed.forEach(code => warn(code));
    // M6: "fever now" delays the start
    const fever = !!doctor && doctor.answers.includes('recentIllness');
    const firstMonday = addDays(mondayOf(today), 7);
    const startDate = fever ? mondayOf(addDays(today, PARAMS.health.feverDelayDays + 6)) : firstMonday;
    if (fever) warn('startDelayed', { date: startDate });
    if (goal.type === 'race' && goal.raceDate && goal.raceDate <= today) errors.push({ code: 'raceDatePast', params: { date: goal.raceDate } });
    const len = planLength({ goal, today, level, weeklyKm, lowBase: g.lowBase, startDate, days });
    if (goal.type === 'race' && goal.raceDate && goal.raceDate > today) {
      if (len.weeks < 1 || (level !== 'beginner' && len.weeks < 2)) errors.push({ code: 'raceTooSoon', params: { weeks: len.weeks, n: len.weeks } });
      if (len.weeks > PARAMS.planWeeks.maxWeeks) errors.push({ code: 'raceTooFar', params: { weeks: len.weeks, n: len.weeks } });
    }
    if (errors.length) return { ok: false, plan: null, warnings, errors };

    // M2: the goal race of the plan before counts as run, also when its result was never logged
    const prevGoal = isObject(inp.previous) && isObject(inp.previous.goal) ? inp.previous.goal : {};
    const raced = prevGoal.type === 'race' && isDateKey(prevGoal.raceDate) && isNum(prevGoal.meters) && prevGoal.raceDate <= today && daysBetween(prevGoal.raceDate, today) <= PARAMS.raceRecovery.lookbackDays
      ? { date: prevGoal.raceDate, km: round1(prevGoal.meters / 1000) } : null;
    const screening = screeningStatus(inp.safety, today);
    const allOut = screening.cleared;
    const intensity = intensityLevel(inp.safety, today);
    const zones = isObject(assessment.zones) ? assessment.zones : null;
    // (coaching review: a run of today shows the pace too, as in rebaseFromRuns)
    const paceRuns = Array.isArray(inp.runs) ? countable(inp.runs).filter(r => runDate(r) <= today) : [];
    const easyPace = easyPaceOf(zones, fallbackPace(paceRuns, today, level === 'beginner'));
    // coaching review: what the running days can hold (the skeleton's peak and long-run cap) is not counted at the 7:00
    // fallback pace when nothing shows the runner's pace (no score, no run): that froze a 28+ km plan on three days at its
    // first week. It counts effortPace.capacity there; the weeks are still sized and capped with the real paces.
    // Without a score the pace of logged runs counts no faster than effortPace.capacity there either (review: a fast 8 km
    // logged as a "run" on the setup day lifted a declared 55 km plan's peak from 40.5 to 50 km).
    // A log of easy running (3+ runs in the pace window) keeps counting at its own pace (re-review: weeks at 4:50 /km
    // sized a 10 km plan to 62 km before; the clamp froze it at 52.5). One or two runs are thin evidence, whether logged
    // today or the day before, so they count no faster than the clamp.
    const guessed = !zones && level !== 'beginner' && runsPace(paceRuns, today) === null;
    const steadyLog = !zones && paceRuns.filter(r => runDate(r) >= addDays(today, -60) && ['easy', 'run', 'long'].includes(r.type) && !isHardRun(r)).length >= 3;
    const capPace = zones || steadyLog ? easyPace
      : guessed ? Math.min(easyPace, PARAMS.effortPace.capacity)
      : Math.max(easyPace, PARAMS.effortPace.capacity);
    const longPace = zones ? zones.easy.slow : capPace * 1.04;
    const marathonSlow = isMarathonSlow(assessment, easyPace);
    const ctx = makeCtx(zones, null, easyPace, 'cs', { level });

    // ---- the skeleton for `weeks` weeks to `raceDate`
    const novice = level === 'beginner' || g.lowBase;
    const cap = doctor ? doctorCapKm(weeklyKm, easyPace) : null;
    if (cap) warn('volumeCapped', { km: cap.km });
    const hoursFam = PARAMS.hoursFamily[intake.weeklyHours];
    const hoursCapKm = hoursFam ? hoursFam.hours * 3600 / easyPace : null;
    const runsPerWeek = days.length;
    const walkDoneKm = WALK_TO_RUN[8][0].continuous / easyPace;   // the 30 min continuous run of walk-to-run week 9
    const skeletonFor = (goalKey, weeks, raceDate) => {
      const longCap = longCaps(goalKey, novice, longPace, marathonSlow, habit ? habit.longKm : null);
      if (cap) longCap.km = Math.min(longCap.km, cap.longKm);
      const lowBase = gates({ goal: { key: goalKey }, intake: { level }, weeklyKm, longest30 }).lowBase;
      let startLongKm = level === 'beginner' ? walkDoneKm * PARAMS.longRun.recentFactor
        : longest30 && isNum(longest30.km) ? longest30.km
          : weeklyKm > 0 ? Math.max(PARAMS.longRun.minKm, weeklyKm * 0.35) : PARAMS.longRun.noHistoryKm;
      if (breakLongKm !== null && level !== 'beginner') startLongKm = Math.max(PARAMS.longRun.minKm, breakLongKm);
      // a beginner starts the running weeks from the running part of walk-to-run week 9 (30 min runs), whatever was declared
      const startKm = level === 'beginner' ? Math.min(days.length, 3) * walkDoneKm * PARAMS.longRun.recentFactor : cap ? cap.km : Math.max(weeklyKm, breakBaseKm);
      const sk = skeleton({
        noGrowth: !!cap,
        weeks, goalKey, level, lowBase, cadence: cadenceOf(level, intake.injury), startDate, raceDate, days,
        habit: level === 'beginner' ? null : habitShare(longest30 ? longest30.km : null, weeklyKm),
        startKm, startLongKm: Math.min(startLongKm, longCap.km), longCaps: longCap, runsPerWeek,
        tuneUp: allOut && level === 'runner' && !!PARAMS.tuneUp[goalKey], hoursCapKm, capacityKm: capacityKm(days.length, capPace, longCap.km, easyMaxFor(habit, days.length, capPace, longCap.km))
      });
      // a race within five weeks: the longest run of the last month still counts
      if (level !== 'beginner' && weeks <= 5 && longest30 && isNum(longest30.km) && breakLongKm === null) sk.reachableKm = Math.max(sk.reachableKm, longest30.km);
      sk.lowBase = lowBase;
      return sk;
    };
    const efforts = raceEfforts(runs, raced).filter(x => daysBetween(x.date, today) <= PARAMS.raceRecovery.lookbackDays);
    // B3: a run on a test day of the plan before may have been the test: a new plan does not forget it
    const attempted = recentAttempt({ plan: inp.previous, assessment, runs: inp.runs, training: { intake, safety: inp.safety, fitness: [], dismissed: inp.dismissed }, profile, recoveryLogs: inp.recoveryLogs, today });
    const inputsFor = lowBase => {
      const inputs = {
        level, weeklyKm: round1(weeklyKm), longestKm: longest30 && isNum(longest30.km) ? round1(longest30.km) : null,
        days, weeklyHours: HOURS_FAMILIES.includes(intake.weeklyHours) ? intake.weeklyHours : null, singles: intake.singles
      };
      if (habit) inputs.habit = habit;                           // M10: what the log says the runner already does
      inputs.longestSource = declaredCounts ? 'declared' : longestEstimated ? 'estimate' : 'log';
      if (fromRunsKm > 0) inputs.weeklySource = 'runs';               // 0.9: the last runs showed more than was declared
      else if (weekly.source === 'log') inputs.weeklySource = 'log';  // 0.9.2: made from a 4-week log (rebaseFromRuns never lifts it)
      if (raced && !runs.some(r => Math.abs(daysBetween(runDate(r), raced.date)) <= 3 && runKm(r) >= 0.9 * raced.km)) inputs.raced = raced;
      if (attempted) inputs.attempted = attempted;
      if (lowBase) inputs.lowBase = true;                        // keeps the novice rules when the plan is too short for bridge weeks
      return inputs;
    };
    const planOf = (meters, raceDate, inputs, test, weeksList) => ({
      id: 'pl-' + today + '-' + key, createdAt: today, rulesVersion: RULES_VERSION, status: 'active',
      goal: meters === null ? { type: 'fitness', meters: null, raceDate: null, targetSeconds: null } : { type: 'race', meters, raceDate, targetSeconds: goal.targetSeconds },
      startDate, inputs, test, weeks: weeksList
    });
    /** The longest run the plan really reaches once the caps of every week are applied (a tiny base, a break or a race before it). */
    const reachOf = (goalKey, raceDate, sk) => {
      const plan = planOf(GOALS[goalKey], raceDate, inputsFor(sk.lowBase), null, sk.weeks);
      const m = materialize({ plan, assessment, runs: inp.runs, training: { intake, safety: inp.safety }, profile, recoveryLogs: inp.recoveryLogs, today, locale: 'cs' });
      return Math.max(0, ...m.weeks.map(w => (isNum(w.longKm) ? w.longKm : 0)));
    };
    // C5: can a race of this distance be prepared safely in `weeks` weeks?
    const raceSafety = (goalKey, weeks, raceDate) => {
      const sk = skeletonFor(goalKey, weeks, raceDate);
      const taper = PARAMS.taper[goalKey].length;
      const neededWeeks = (level === 'beginner' ? walkWeeks(days) : 0) + (sk.lowBase ? BRIDGE_WEEKS : 0) + taper;
      const raceKm = GOALS[goalKey] / 1000;
      const neededKm = PARAMS.longRun.raceShareMin[goalKey] * raceKm;
      const walkOk = level !== 'beginner' || sk.walkWeeks >= walkWeeks(days);
      let reachable = level === 'beginner' && walkOk ? Math.max(sk.reachableKm, walkDoneKm) : sk.reachableKm;
      const enoughWeeks = weeks >= neededWeeks && walkOk;
      let checked = false;
      if (level !== 'beginner' && enoughWeeks && reachable >= neededKm && weeks <= PARAMS.planWeeks.maxWeeks && (weeklyKm < neededKm * 2.5 || brk || raced || efforts.length)) {
        checked = true;
        const real = Math.max(reachOf(goalKey, raceDate, sk), weeks <= 5 && longest30 && isNum(longest30.km) && breakLongKm === null ? longest30.km : 0);
        if (real < neededKm - 0.1) reachable = Math.min(reachable, real);
      }
      return { ok: enoughWeeks && reachable + 1e-9 >= neededKm, enoughWeeks, checked, sk, neededWeeks, reachableKm: reachable, neededKm, raceKm };
    };
    let weeks = len.weeks, raceDateUsed = len.raceDate, sk, safety = null;
    if (key === 'fitness') sk = skeletonFor(key, weeks, null);
    else {
      safety = raceSafety(key, weeks, raceDateUsed);
      const sundayOf = n => addDays(startDate, 7 * (n - 1) + 6);
      let earliest = null;
      if (!safety.ok) {
        for (let n = Math.max(2, weeks + 1); n <= PARAMS.planWeeks.maxWeeks; n++) {
          const x = raceSafety(key, n, sundayOf(n));
          if (x.ok) { earliest = n; break; }
          if (x.checked) n += 3;                                  // (the full check is the slow part: every fourth week)
        }
      }
      if (!safety.ok && len.proposed && earliest) {
        weeks = earliest; raceDateUsed = sundayOf(earliest); safety = raceSafety(key, weeks, raceDateUsed);
        warn('planExtended', { weeks, n: weeks });
      }
      if (!safety.ok) {
        const shorter = RACE_GOALS.slice(0, RACE_GOALS.indexOf(key)).reverse().filter(k => days.length >= needDays(k) && raceSafety(k, weeks, raceDateUsed).ok);
        errors.push({ code: 'raceUnsafe', params: {
          // (reason: what is missing; rounded so that "about" never equals "at least")
          reason: safety.reachableKm + 1e-9 < safety.neededKm ? 'longRun' : 'weeks',
          weeks, n: weeks, neededWeeks: safety.neededWeeks, reachableKm: Math.floor(safety.reachableKm * 10 + 1e-6) / 10, neededKm: Math.ceil(safety.neededKm * 10 - 1e-6) / 10, raceKm: round1(safety.raceKm),
          earliestRaceDate: earliest ? sundayOf(earliest) : null, alternatives: shorter.concat(['fitness'])
        } });
        return { ok: false, plan: null, warnings, errors };
      }
      sk = safety.sk;
    }
    if (len.status === 'short') warn('planShort', { weeks: len.weeks, n: len.weeks });
    if (len.status === 'long') warn('planLong', { weeks: len.weeks, n: len.weeks });
    if (len.proposed) warn('raceDateProposed', { date: raceDateUsed });
    if (goal.custom) warn('customDistance', { distance: distanceLabel(goal.meters, 'cs') });
    if (sk.bridgeWeeks > 0) warn('bridge', { weeks: sk.bridgeWeeks, n: sk.bridgeWeeks });
    if (days.length === 2) warn('addThirdDay');
    if (days.length >= 2 && !spreadDays(days)) warn('adjacentDays');
    if (safety && safety.reachableKm < PARAMS.longRun.raceShareWarn * safety.raceKm) {
      warn('longShort', { km: round1(safety.reachableKm), pct: Math.round(safety.reachableKm / safety.raceKm * 100) });
    }

    // ---- the first test (spec §1.6, contract §8)
    const anchor = isObject(assessment.anchor) && isObject(assessment.anchor.primary) && !assessment.anchor.primary.floorOnly
      && !(assessment.anchor.primary.ageDays > Fit().ANCHOR.maxAgeDays);
    const acceptedFresh = !!assessment.accepted && !(isDateKey(assessment.accepted.at) && daysBetween(assessment.accepted.at, today) > Fit().ANCHOR.maxAgeDays);
    if (level === 'runner' && !anchor && !acceptedFresh && (assessment.accepted || isObject(assessment.anchor))) warn('scoreOld');
    let testKind = null;
    if (level === 'beginner') testKind = 'talkTest';
    else if (!anchor && !acceptedFresh) {
      testKind = allOut && inp.testKind !== 'talkTest' ? 'timeTrial' : 'talkTest';
      if (testKind === 'timeTrial' && !timeTrialFits(longest30 ? longest30.km : null, weeklyKm, ctx)) { testKind = 'talkTest'; warn('testTooLong', { km: round1(timeTrialKm(ctx, true)) }); }
    }
    if (!screening.answered || screening.expired) warn('screeningMissing');
    if (!allOut && (testKind === 'talkTest' || level === 'beginner' || goal.type === 'race')) warn('screeningNotCleared');
    if (intensity === 'easy' && level === 'runner') warn('intensityLimited');
    if (level === 'runner' && assessment.status === 'beginner') warn('effortBased');
    let test = null;
    if (testKind) {
      const range = testWindow(today, startDate);
      if (fever) range.from = startDate;
      // C7: a test is never placed within 10 days before the race (a talk test only needs to stay off its eve)
      const gap = testKind === 'timeTrial' ? PARAMS.test.raceGapDays : 1;
      // B1, B3, M2: no all-out effort right after a break (an open one ends tomorrow at the earliest) or a race, nor within
      // 14 days of another one (the test day of the plan before counts when something was run on it)
      const allOutDates = runs.filter(isAllOutRun).map(runDate).concat(attempted ? [attempted] : []);
      const afterBreak = d => !!brk && daysBetween(brk.ongoing ? addDays(today, 1) : brk.returnDate, d) < brk.step.noAllOutDays;
      const blocked = d => goal.type === 'race' && daysBetween(d, raceDateUsed) <= gap
        || testKind === 'timeTrial' && (afterBreak(d) || efforts.some(x => d > x.date && daysBetween(x.date, d) < x.step.noAllOut) || allOutDates.some(x => d > x && daysBetween(x, d) < PARAMS.test.allOutGapDays));
      const chosen = isDateKey(inp.testDate) && inp.testDate >= range.from && inp.testDate <= range.to && !blocked(inp.testDate);
      if (inp.testDate != null && !chosen) warn('testDateIgnored', { date: isDateKey(inp.testDate) ? inp.testDate : null });
      let found = chosen ? { date: inp.testDate, gapOk: true } : findTestDate({ from: range.from, to: range.to, days, runs, blocked });
      if (!found && testKind === 'timeTrial') {
        found = findTestDate({ from: range.to, to: addDays(range.to, PARAMS.test.searchDays), days, runs, blocked });
        if (found) warn('testAfterBreak', { date: found.date });
      }
      if (found) {
        test = { kind: testKind, sessionId: 'plan-' + found.date };
        if (!found.gapOk) warn('testGap');
      }
    }

    if (brk && level === 'runner') warn('breakStart', { days: brk.days, n: brk.days, pct: Math.round(brk.step.factor * 100) });
    const wanted = quality0(days, level, intake.weeklyHours, !!intake.singles);
    const qCount = weekLayout(days, { quality: wanted }).filter(x => /^q/.test(x.slot)).length;
    if (qCount < wanted) warn('qualityReduced');
    const inputs = inputsFor(g.lowBase);
    const plan = planOf(goal.type === 'fitness' ? null : goal.meters, raceDateUsed, inputs, test, sk.weeks);
    return { ok: true, plan, warnings, errors };
  }

  /** Long runs by time (§5.2): marathon prediction over 4:15, or an equally slow easy pace when there is none. */
  function isMarathonSlow(assessment, easyPace) {
    const pr = isObject(assessment) && isObject(assessment.predictions) ? assessment.predictions[42195] : null;
    const seconds = isObject(pr) && isNum(pr.seconds) ? pr.seconds : 42.195 * easyPace * PARAMS.effortPace.MP;
    return seconds > PARAMS.longRun.marathon.timeBasedAboveSeconds;
  }

  // ---------------------------------------------------------------- materialize

  function weekKindOf(w) { return w ? w.kind : 'build'; }
  /** Weekdays of the walk-to-run sessions: up to 3, with a rest day between them whenever the days allow it. */
  function walkDays(days) {
    const list = validDays(days);
    for (let n = Math.min(3, list.length); n > 2; n--) {
      const pick = chooseSpread(list, n, []);
      if (pick.gap >= 2) return pick.days.slice().sort((a, b) => a - b);
    }
    return list.length <= 2 ? list : chooseSpread(list, 2, []).days.slice().sort((a, b) => a - b);
  }
  /** Seconds of a walk-to-run step (0-26): total with the walks, and its longest continuous running part. */
  function walkStep(step) {
    const week = Math.floor(step / 3), list = WALK_TO_RUN[week], set = list[Math.min(step % 3, list.length - 1)];
    if (set.uniform) return { week, run: step % 3, total: 2 * WALK_SECONDS + (set.uniform[0] + set.uniform[1]) * set.uniform[2] + set.final, continuous: Math.max(set.uniform[0], set.final) };
    if (set.seq) return { week, run: step % 3, total: 2 * WALK_SECONDS + sum(set.seq.map(x => x[1])), continuous: Math.max.apply(null, set.seq.filter(x => x[0] === 'r').map(x => x[1])) };
    return { week, run: step % 3, total: 2 * WALK_SECONDS + set.continuous, continuous: set.continuous };
  }
  /** Whether a logged run completes a walk-to-run step: full, or not cut short and >= 80 % of its time, without pain. */
  function passesWalkStep(run, step) {
    const pain = painOf(run);
    if (pain && isNum(pain.level) && pain.level >= PARAMS.readiness.painRed) return false;
    if (run.completion === 'partial' || run.completion === 'stopped') return false;
    return run.completion === 'full' || Number(run.movingSeconds) >= 0.8 * walkStep(step).total;
  }

  /**
   * breaksOf(runs, from, today) -> the breaks of 8+ days without a run that end (first run, or today for one
   * that is still going on) on or after `from`, oldest first: { lastRun, returnDate, days, ongoing, step, ladder }.
   */
  function breaksOf(runs, from, today) {
    const dates = Array.from(new Set(runs.map(runDate).filter(d => d <= today))).sort();
    const out = [];
    const points = dates.length && dates[dates.length - 1] < today ? dates.concat([today]) : dates;
    for (let i = 1; i < points.length; i++) {
      const days = daysBetween(points[i - 1], points[i]) - 1;
      if (days <= PARAMS.breakLadder.continueMaxDays || points[i] < from) continue;
      const step = PARAMS.breakLadder.steps.find(x => days <= x.maxDays);
      out.push({ lastRun: points[i - 1], returnDate: points[i], days, ongoing: points[i] === today && dates[dates.length - 1] < today, step, ladder: step.ladder });
    }
    return out;
  }

  /**
   * B1 / M3: the breaks that matter for a plan made on `createdAt`: those in the plan, and those before it whose return
   * lies in the last weeks (the windows and the ladder go on over the plan start).
   */
  function planBreaks(runs, createdAt, today) {
    const L = PARAMS.breakLadder;
    // one or two lonely runs between two breaks (a test, a short try) do not end the first one: it is one long break
    const runDays = Array.from(new Set(runs.map(runDate))).sort();
    const list = [];
    for (const b of breaksOf(runs, addDays(createdAt, -2 * L.planLookbackLongDays), today)) {
      const prev = list[list.length - 1];
      const lonely = prev ? runDays.filter(d => d >= prev.returnDate && d <= b.lastRun) : [];
      if (prev && lonely.length <= 2 && daysBetween(prev.returnDate, b.lastRun) <= 7) {
        const days = daysBetween(prev.lastRun, b.returnDate) - 1, step = L.steps.find(x => days <= x.maxDays);
        list[list.length - 1] = Object.assign({}, b, { lastRun: prev.lastRun, days, step, ladder: step.ladder });
      } else list.push(b);
    }
    return list
      .filter(b => b.returnDate >= addDays(createdAt, -(b.days > 28 ? L.planLookbackLongDays : L.planLookbackDays)));
  }
  /** The break a runner is in (or just out of) on `today`, for a plan made today: the last one of planBreaks, or null. */
  function currentBreak(runs, today) {
    const list = planBreaks(runs, today, today);
    const b = list[list.length - 1] || null;
    return b && (b.ongoing || daysBetween(b.returnDate, today) <= 7 * PARAMS.breakLadder.rebuildWeeks) ? b : null;
  }

  // ---- M2: the reverse taper after races

  function raceStep(km) { return PARAMS.raceRecovery.steps.find(x => km >= x.minKm); }
  /**
   * raceEfforts(runs, raced?) -> [{ date, km, runId, step, unusual }]: logged races, and runs that were as good as one
   * (marathon length, or far longer than anything in the six weeks before). raced: { date, km } a race known only from the plan before.
   */
  function raceEfforts(runs, raced) {
    const R = PARAMS.raceRecovery;
    const list = runs.slice().sort((a, b) => runDate(a).localeCompare(runDate(b)));
    const out = [];
    for (const r of list) {
      const km = runKm(r), d = runDate(r);
      if (r.type === 'race' || (r.allOut === true && km >= 8)) { out.push({ date: d, km, runId: r.id, step: raceStep(km), unusual: false }); continue; }
      if (km < R.unusualKm) continue;
      const marathon = km >= R.marathonKm[0] && km <= R.marathonKm[1];
      const before = list.filter(x => runDate(x) < d && runDate(x) >= addDays(d, -R.unusualDays)).map(runKm);
      const longest = Math.max(0, ...before);
      if (marathon && longest < 38) out.push({ date: d, km, runId: r.id, step: raceStep(km), unusual: true });
      else if (before.length >= 3 && km >= R.unusualFactor * longest && Number(r.movingSeconds) >= R.unusualMinutes * 60) out.push({ date: d, km, runId: r.id, step: raceStep(Math.min(km, 20)), unusual: true });
    }
    if (isObject(raced) && isDateKey(raced.date) && isNum(raced.km) && !out.some(x => Math.abs(daysBetween(x.date, raced.date)) <= 3)) out.push({ date: raced.date, km: raced.km, runId: null, step: raceStep(raced.km), unusual: false });
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  // ---- M1: illness and pain

  /** Illness as known on date d (from check-ins up to d): { ill, until, allOutUntil, days, first, last } or null. */
  function illStateOn(d, illDates) {
    const H = PARAMS.health;
    let first = null, last = null;
    for (const x of illDates) {
      if (x > d) break;
      if (last === null || daysBetween(last, x) > H.illGapDays) first = x;
      last = x;
    }
    if (last === null) return null;
    const days = daysBetween(first, last) + 1;
    const until = addDays(last, clamp(days, H.illMinDays, H.illMaxDays));
    const allOutUntil = addDays(last, clamp(2 * days, H.illAllOutMin, H.illAllOutMax));
    if (d > until && d > allOutUntil) return null;
    return { ill: last === d, until, allOutUntil, days, first, last };
  }
  function illDatesOf(logs) { return Array.from(new Set(logs.filter(l => isObject(l) && l.ill === true && isDateKey(l.date)).map(l => l.date))).sort(); }

  /** Everything painStateOn needs, prepared once: painful and other runs per day, check-ins with pain. */
  function painData(runs, logs, safety) {
    const H = PARAMS.health;
    const byDay = new Map();
    for (const r of runs) {
      const d = runDate(r);
      const p = painOf(r), red = painLevelOf(r) === 'red';
      const severe = red && p && (p.level !== null && p.level >= H.severePain || r.completion === 'stopped');
      const explicit = !red && painLevelOf(r) === null && (isObject(p) || r.source !== 'strava' || typeof r.planSessionId === 'string' || typeof r.completion === 'string' || typeof r.feel === 'string');
      const x = byDay.get(d) || { red: false, severe: false, mild: false, free: false, unknown: false };
      x.red = x.red || red; x.severe = x.severe || severe; x.mild = x.mild || painLevelOf(r) === 'mild';
      if (explicit) x.free = true; else if (!red) x.unknown = true;
      byDay.set(d, x);
    }
    const s = isObject(safety) ? safety : {};
    return {
      days: Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0])),
      hasRed: Array.from(byDay.values()).some(x => x.red),
      logs: Array.from(new Set(logs.filter(l => isObject(l) && l.pain === true && isDateKey(l.date)).map(l => l.date))).sort(),
      cleared: isDateKey(s.painClearedAt) ? s.painClearedAt : null
    };
  }
  /**
   * painStateOn(d, data) -> null | { stage: 'rest' | 'red' | 'return' | 'stop', last, since, severe, left }. rest: three days off
   * after pain of 7+ or a run stopped with pain, whatever the runner answers; red: only a short easy run or rest; return: pain-free runs of at most 45 minutes, no fast or long run; stop: no running until it is cleared.
   */
  function painStateOn(d, data) {
    const H = PARAMS.health;
    if (!data || (!data.hasRed && data.logs.length < H.stopLogs)) return null;
    let last = null, severe = false, free = 0, reports = [], since = null;
    for (const [day, x] of data.days) {
      if (day >= d) break;
      if (x.red) { if (last === null || free >= 2) { reports = []; since = day; } last = day; severe = reports.length && free < 2 ? severe || x.severe : x.severe; reports.push({ day, severe: x.severe }); free = 0; }
      else if (last !== null && !x.mild && (x.free || (x.unknown && daysBetween(last, day) >= H.unknownClearDays))) free += 1;
    }
    const cleared = data.cleared !== null && data.cleared <= d ? data.cleared : null;
    // severe pain again within a week of "the pain is gone" (also on that very day): stop, until it is cleared again
    const lastReport = reports[reports.length - 1] || null;
    const relapse = cleared !== null && reports.some(x => x.severe && daysBetween(cleared, x.day) >= 0 && daysBetween(cleared, x.day) <= H.relapseDays
      && (x.day > cleared || data.days.some(([day, y]) => y.red && day < x.day && daysBetween(day, x.day) <= H.stopDays)));
    const resting = lastReport !== null && lastReport.severe && daysBetween(last, d) <= H.restDays;
    if (relapse && free < 2 && daysBetween(last, d) <= H.stopDays) return { stage: 'stop', last, since: since || last, severe: true, left: H.severeFreeRuns };
    if (cleared !== null && last !== null && cleared >= last) {
      if (resting) return { stage: 'rest', last, since, severe, left: H.severeFreeRuns };
      // "the pain is gone": the runner's word ends the red days, the way back stays step by step
      let n = 0;
      for (const [day, x] of data.days) if (day >= cleared && day < d && !x.red && !x.mild) n += 1;
      const left = (severe ? H.severeFreeRuns : H.freeRuns) - n;
      return left > 0 && daysBetween(cleared, d) <= H.redDays ? { stage: 'return', last, since, severe, left } : null;
    }
    const from = addDays(last === null ? d : last, -H.stopDays);      // (counted back from the last report: the stop does not end because older ones age)
    const recent = reports.filter(x => x.day >= from && (cleared === null || x.day > cleared));
    const logDays = data.logs.filter(x => x <= d && x >= addDays(d, -14) && (cleared === null || x > cleared)).length;
    const stopByRuns = last !== null && free < 2 && (recent.length >= H.stopRuns || recent.filter(x => x.severe).length >= H.stopSevere);
    const lastLog = data.logs.filter(x => x <= d).pop() || null;
    const stopByLogs = logDays >= H.stopLogs && lastLog !== null && daysBetween(lastLog, d) <= 3;
    const lastAny = [last, lastLog].filter(Boolean).sort().pop();
    if ((stopByRuns || stopByLogs) && daysBetween(lastAny, d) <= H.stopDays) return { stage: 'stop', last: lastAny, since: since || lastAny, severe, left: H.severeFreeRuns };
    if (last === null) return null;
    if (resting) return { stage: 'rest', last, since, severe, left: H.severeFreeRuns };
    const gone = daysBetween(last, d);
    if (gone <= PARAMS.readiness.painDays || (free === 0 && gone <= H.redDays)) return { stage: 'red', last, since, severe, left: severe ? H.severeFreeRuns : H.freeRuns };
    const left = (severe ? H.severeFreeRuns : H.freeRuns) - free;
    return left > 0 && gone <= H.redDays ? { stage: 'return', last, since, severe, left } : null;
  }

  /** The day from which the ten careful days after a painful spell count (it was cleared, or the first pain-free run), or null. */
  function painEaseFrom(d, data) {
    const H = PARAMS.health;
    if (!data || !data.hasRed) return null;
    let last = null, first = null;
    for (const [day, x] of data.days) {
      if (day >= d) break;
      if (x.red) { last = day; first = null; }
      else if (last !== null && first === null && !x.mild && (x.free || (x.unknown && daysBetween(last, day) >= H.unknownClearDays))) first = day;
    }
    if (last === null) return null;
    const from = data.cleared !== null && data.cleared <= d && data.cleared >= last ? data.cleared : first;
    return from !== null && daysBetween(from, d) < H.easeDays ? from : null;
  }

  /** Why a logged first test cannot set paces, or null when it can ('distance' | 'stopped' | 'notAllOut' | 'implausible'). */
  function testProblem(run) {
    if (run.completion === 'stopped' || run.completion === 'partial') return 'stopped';
    if (run.allOut === false) return 'notAllOut';
    if (Fit().snapMeters(runKm(run)) !== 5000) return 'distance';
    return Fit().plausibleRace(Number(run.movingSeconds), 5000) ? null : 'implausible';
  }
  /**
   * findTestRun(plan, runs, today) -> { run, kind, problem } of the plan's test, wherever it was logged (C7, M7):
   * a run linked by planSessionId on any day, else an unlinked 5 km test / race / all-out run dated since the test
   * was set (time trial), or a run of 15+ minutes from 3 days before the test date on (talk test). `problem` names
   * why a linked time trial is not usable.
   */
  function findTestRun(plan, runs, today) {
    const test = isObject(plan) && isObject(plan.test) && typeof plan.test.sessionId === 'string' ? plan.test : null;
    const none = { run: null, kind: null, problem: null };
    if (!test) return none;
    const since = isDateKey(test.setAt) ? test.setAt : plan.createdAt;
    const list = runs.filter(r => runDate(r) <= today).slice().sort((a, b) => runDate(a).localeCompare(runDate(b)));
    const linked = list.filter(r => r.planSessionId === test.sessionId && (!isDateKey(test.setAt) || runDate(r) >= test.setAt));
    const talkOk = r => r.completion === 'full' || Number(r.movingSeconds) >= PARAMS.test.talkTestMinSeconds;
    let problem = null;
    if (test.kind === 'timeTrial') {
      const good = linked.find(r => testProblem(r) === null)
        || list.find(r => runDate(r) >= since && (r.type === 'test5k' || r.type === 'race' || r.allOut === true) && testProblem(r) === null);
      if (good) return { run: good, kind: 'timeTrial', problem: null };
      if (linked.length) problem = testProblem(linked[linked.length - 1]);
    }
    const date = test.sessionId.slice(5);
    // a talk test was shown and run (the session is logged as an easy run): done, whatever the stored kind is
    if (test.kind === 'timeTrial' && problem !== null) {
      const shown = linked.find(r => r.type === 'easy' && r.allOut !== true && r.completion !== 'stopped' && talkOk(r));
      if (shown) return { run: shown, kind: 'talkTest', problem: null, asShown: true };
    }
    const talk = linked.find(talkOk) || list.find(r => runDate(r) >= since && runDate(r) >= addDays(date, -3) && !r.planSessionId && talkOk(r));
    if (talk) return { run: talk, kind: 'talkTest', problem };
    return { run: null, kind: null, problem };
  }

  /**
   * The session a plan showed on a past day, from what was known that morning (the runs before it, the check-ins up to it),
   * or null. Used for what a logged test session really was (B3).
   */
  const shownCache = new Map();
  function shownOn(input, date) {
    const t = isObject(input.training) ? input.training : {};
    const runs = (Array.isArray(input.runs) ? input.runs : []).filter(r => validRun(r) && runDate(r) < date);
    const until = list => (Array.isArray(list) ? list : []).filter(x => isObject(x) && !(isDateKey(x.at) && x.at > date));
    const logs = (Array.isArray(input.recoveryLogs) ? input.recoveryLogs : []).filter(l => isObject(l) && l.date <= date);
    // (asked again on every render while a run on a test day is not answered: the same question has the same answer)
    const key = JSON.stringify([input.plan.id, input.plan.createdAt, input.plan.test, date, runs.length, round1(sum(runs.map(runKm))), runs.length ? runs[runs.length - 1].id : null, logs.length, logs[logs.length - 1] || null,
      until(t.fitness).length, until(t.dismissed).length, until(t.overrides).length, t.safety, input.plan.inputs]);
    if (shownCache.has(key)) return shownCache.get(key);
    const training = Object.assign({}, t, { fitness: until(t.fitness), dismissed: until(t.dismissed), overrides: until(t.overrides) });
    let assessment = input.assessment;
    try { assessment = Fit().assess({ runs, profile: input.profile, training: Object.assign({}, training, { plan: input.plan }), today: date }); } catch (e) { /* the paces of today */ }
    const m = materialize({ plan: input.plan, assessment, runs, training, profile: input.profile, recoveryLogs: logs,
      plannedWorkouts: [], today: date, locale: 'cs', weeksAhead: 0, asShown: true });
    const today = m && m.today ? { type: m.today.type } : null;
    if (shownCache.size > 200) shownCache.clear();
    shownCache.set(key, today);
    return today;
  }
  /** A run that may be the all-out 5 km of its day: a 5 km one first (the fastest), then the fastest of the others. */
  function bestTestRun(list) {
    const five = r => Fit().snapMeters(runKm(r)) === 5000;
    const pace = r => Number(r.movingSeconds) / runKm(r);
    return list.slice().sort((x, y) => (five(y) - five(x)) || ((runKm(y) >= 2.5) - (runKm(x) >= 2.5)) || pace(x) - pace(y))[0] || null;
  }

  /** Date-only readiness verdict from the stored logs and runs (red on the day), used to postpone a test. */
  function levelOn(date, recoveryLogs, runs, safety) { return readiness({ recoveryLogs, runs: runs.filter(r => runDate(r) < date), today: date, dateOnly: true, safety }).level; }
  /** Pain on a run: 'red' (level >= 4, unknown level, or a run stopped with pain), 'mild', or null. */
  function painLevelOf(run) {
    const p = painOf(run);
    if (!p || p.level === 0) return null;
    return p.level === null || p.level >= PARAMS.readiness.painRed || run.completion === 'stopped' ? 'red' : 'mild';
  }

  /**
   * materialize({ plan, assessment, runs, training, profile, recoveryLogs, plannedWorkouts, today, locale })
   * -> Materialized (contract §4). `weeksAhead` (simulations only) leaves out later weeks. Deterministic and "as of" today: past days use the runs dated before
   * them; today and later use the planned sessions as the projection.
   */
  function materialize(input) {
    const inp = isObject(input) ? input : {};
    const plan = isObject(inp.plan) ? inp.plan : null;
    const today = inp.today;
    if (!plan || !Array.isArray(plan.weeks) || !plan.weeks.length) return null;
    if (!isDateKey(today)) throw new TypeError("VeyvoPlanner.materialize: today must be 'YYYY-MM-DD'");
    const locale = normLocale(inp.locale);
    const training = isObject(inp.training) ? inp.training : {};
    const assessment = isObject(inp.assessment) ? inp.assessment : {};
    const allRuns = (Array.isArray(inp.runs) ? inp.runs : []).filter(validRun);
    const runs = countable(allRuns);        // M5: what may feed volume, breaks and the longest run (statuses, pain and tests read allRuns)
    const recoveryLogs = Array.isArray(inp.recoveryLogs) ? inp.recoveryLogs : [];
    const safety = isObject(training.safety) ? training.safety : {};
    const createdAt = isDateKey(plan.createdAt) ? plan.createdAt : plan.weeks[0].start;
    const inputs = isObject(plan.inputs) ? plan.inputs : {};
    const days = validDays(inputs.days && inputs.days.length ? inputs.days : inp.profile && inp.profile.days);
    const events = [];
    // a stored race distance that is not one of the four (data review, minor 7): the profile's goal, never a throw
    let goalKey = goalKeyOf(plan.goal);
    if (goalKey !== 'fitness' && !(isNum(plan.goal.meters) && Math.abs(plan.goal.meters / GOALS[goalKey] - 1) <= 0.03)) {
      events.push('goalInvalid');
      goalKey = goalKeyOfMeters(Number(inp.profile && inp.profile.goalDistanceKm) * 1000) || '5k';
    }
    const isRace = goalKey !== 'fitness';
    const level = inputs.level === 'beginner' ? 'beginner' : 'runner';
    const novice = level === 'beginner' || inputs.lowBase === true || plan.weeks.some(w => w.phase === 'bridge');
    const screening = screeningStatus(training.safety, today);
    const saidYes = !screening.cleared && screeningYes(training.safety).length > 0;
    const allOut = screening.cleared;
    const intensity = intensityLevel(training.safety, today);
    const zones = isObject(assessment.zones) ? assessment.zones : null;
    const hrCaps = (zones && zones.hr) || (isObject(assessment.hr) && isObject(assessment.hr.caps) ? assessment.hr.caps : null);
    const easyPace = easyPaceOf(zones, fallbackPace(runs, today, level === 'beginner'));
    const racePace = {};
    if (isObject(assessment.predictions)) {
      for (const m of Object.keys(assessment.predictions)) {
        const pr = assessment.predictions[m];
        if (isObject(pr) && isNum(pr.seconds)) racePace[m] = pr.seconds / (Number(m) / 1000);
      }
    }
    const ctx = makeCtx(zones, hrCaps, easyPace, locale, { racePace, level });
    const longPace = paceOf(ctx, 'long');
    const marathonSlow = isMarathonSlow(assessment, easyPace);
    const habitual = isObject(inputs.habit) && level === 'runner' ? inputs.habit : null;
    const caps = longCaps(goalKey, novice, longPace, marathonSlow, habitual ? habitual.longKm : null);
    const easyMaxMin = easyMaxFor(habitual, days.length, easyPace, caps.km);
    const doctor = doctorState(safety);
    const doctorCap = doctor ? doctorCapKm(isNum(inputs.weeklyKm) ? inputs.weeklyKm : 0, easyPace) : null;
    if (doctorCap) caps.km = Math.min(caps.km, doctorCap.longKm);
    const cadence = cadenceOf(level, training.intake && training.intake.injury);
    const raceDate = isRace && plan.goal && isDateKey(plan.goal.raceDate) ? plan.goal.raceDate : null;
    const habit = level === 'beginner' ? null : habitShare(inputs.longestKm, inputs.weeklyKm);

    // ---- weeks (fitness plans continue the last block, R9)
    const weeks = plan.weeks.map(w => Object.assign({}, w));
    if (!isRace) {
      const block = PARAMS.fitness.blockWeeks;
      const lastBlock = weeks.slice(-block);
      while (addDays(weeks[weeks.length - 1].start, 7) <= addDays(today, 7) && weeks.length < 520) {
        const src = lastBlock[(weeks.length - plan.weeks.length) % block];
        weeks.push({ start: addDays(weeks[weeks.length - 1].start, 7), phase: src.phase === 'walkToRun' ? 'build' : src.phase, kind: src.kind, plannedKm: src.plannedKm, plannedLongKm: src.plannedLongKm, rolling: true });
      }
    }
    const planStart = weeks[0].start;
    const lastDay = addDays(weeks[weeks.length - 1].start, 6);
    const preStart = addDays(planStart, -7);
    const weekIndexOf = date => Math.floor(daysBetween(planStart, date) / 7);

    // ---- indexes
    const runsByDate = new Map();
    for (const r of runs) { const d = runDate(r); if (!runsByDate.has(d)) runsByDate.set(d, []); runsByDate.get(d).push(r); }
    const allByDate = new Map();
    for (const r of allRuns) { const d = runDate(r); if (!allByDate.has(d)) allByDate.set(d, []); allByDate.get(d).push(r); }
    const ranOn = d => allByDate.has(d);
    const maxOn = new Map();                // the longest run of a day; a race of 15+ km is no training long run (M2)
    runsByDate.forEach((list, d) => maxOn.set(d, longestOf(list)));
    const runsBySession = new Map();
    for (const r of allRuns) if (typeof r.planSessionId === 'string') { if (!runsBySession.has(r.planSessionId)) runsBySession.set(r.planSessionId, []); runsBySession.get(r.planSessionId).push(r); }
    // overrides made before this plan belong to an earlier plan (data review, minor 2)
    const overrides = new Map();
    (Array.isArray(training.overrides) ? training.overrides : [])
      .filter(o => isObject(o) && isDateKey(o.date) && !(isDateKey(o.at) && isDateKey(plan.createdAt) && o.at < plan.createdAt))
      .forEach(o => overrides.set(o.date + '|' + o.kind, o));
    const overrideOn = date => {
      for (const kind of ['rest', 'skip', 'move', 'easy', 'shorten']) { const o = overrides.get(date + '|' + kind); if (o) return o; }
      return null;
    };
    const booked = new Map();
    (Array.isArray(inp.plannedWorkouts) ? inp.plannedWorkouts : []).filter(p => isObject(p) && isDateKey(p.date)).forEach(p => booked.set(p.date, p));

    // projected km per date: actual runs before today (and on any day that has runs), else sessions
    const projected = new Map();   // date -> km of planned session (dates >= today without runs)
    const kmOn = date => {
      const list = runsByDate.get(date);
      if (list && list.length) return sum(list.map(runKm));
      if (ranOn(date)) return 0;
      if (date >= today && projected.has(date)) return projected.get(date);
      return 0;
    };
    const weekKmFrom = start => { let s = 0; for (let i = 0; i < 7; i++) s += kmOn(addDays(start, i)); return s; };
    /** B4: the run that was this session, logged on another day (linked; within a week, since the plan was made), or null. */
    const runElsewhere = (id, date) => {
      const list = runsBySession.get(id);
      return (list && list.find(r => runDate(r) !== date && runDate(r) >= createdAt && runDate(r) <= today && Math.abs(daysBetween(runDate(r), date)) <= PARAMS.actual.linkDays)) || null;
    };
    const hardLogged = Array.from(new Set(allRuns.filter(isHardRun).map(runDate))).sort();       // B4: what was really hard
    /** A logged hard run on one of the n days before d. */
    const hardBefore = (d, n) => { for (let i = 1; i <= n; i++) if (hardLogged.includes(addDays(d, -i))) return true; return false; };
    const declaredRun = declaredLongestOf(plan, runs);
    // walk-to-run: only the continuous running part of a run-walk counts as "the longest run" (C6)
    const hasWalk = level === 'beginner' && weeks.some(w => w.phase === 'walkToRun');
    const contKm = new Map();      // run-walk date -> km of its longest continuous part
    let walkEnd = null;            // the Monday the running weeks start
    const longestScan = (from, date, start) => {
      let best = start;
      for (let n = dayNum(from), end = dayNum(date); n < end; n++) {
        const d = keyOf(n);
        const ran = maxOn.get(d);
        if (ran !== undefined) best = Math.max(best, ran);
        else if (d >= today && projected.has(d)) best = Math.max(best, projected.get(d));
      }
      return best;
    };
    const longestIn = (from, date) => {
      let best = 0;
      if (hasWalk) {
        contKm.forEach((km, d) => { if (d >= from && d < date && (d >= today || ranOn(d))) best = Math.max(best, km); });
        if (!walkEnd) return best;
        const lo = from > walkEnd ? from : walkEnd;
        return longestScan(lo, date, best);
      }
      if (declaredRun && declaredRun.date >= from && declaredRun.date < date) best = declaredRun.km;
      return longestScan(from, date, best);
    };
    const longestBefore = (date, ndays) => longestIn(addDays(date, -ndays), date);
    /** The longest logged run on the n days before date (no declared or planned run counts), 0 when none. */
    const loggedLongBefore = (date, ndays) => {
      let best = 0;
      maxOn.forEach((km, d) => { if (d >= addDays(date, -ndays) && d < date && d <= today && isNum(km)) best = Math.max(best, km); });
      return best;
    };

    // ---- breaks (C1, M3): derived from the runs, so every week keeps its ladder state on every later day
    const baseKm = isNum(inputs.weeklyKm) && inputs.weeklyKm > 0 ? inputs.weeklyKm : 0;
    const preWeekKm = monday => { let s = 0; for (let i = 0; i < 7; i++) s += sum((runsByDate.get(addDays(monday, i)) || []).map(runKm)); return s; };
    // a runner who declared their running and then logged nothing: the break starts on the day before the plan
    const declaredDay = level === 'runner' && (declaredRun || (baseKm > 0 && !runs.some(r => runDate(r) < createdAt))) ? addDays(createdAt, -1) : null;
    const breaks = planBreaks(declaredDay ? runs.concat([{ date: declaredDay, distance: 0 }]) : runs, createdAt, today);
    const preBreak = breaks.filter(b => weekIndexOf(b.returnDate) < 0).pop() || null;
    // (a week before the plan counts at least the typical week it was made from, unless it lies after a break)
    const weekActual = monday => (monday < planStart && !(preBreak && monday > mondayOf(preBreak.lastRun)) ? Math.max(preWeekKm(monday), baseKm) : preWeekKm(monday));
    const bestMean = list => { const top = list.slice().sort((a, b) => b - a).slice(0, PARAMS.weeklyGrowth.levelBest); return top.length ? sum(top) / top.length : 0; };
    for (const [i, b] of breaks.entries()) {
      const before = i > 0 && daysBetween(breaks[i - 1].returnDate, b.lastRun) < 7 * PARAMS.breakLadder.levelWeeks ? breaks[i - 1] : null;      // a break right after another one
      const monday = mondayOf(b.lastRun);
      const weeksBefore = [];
      for (let i = 0; i < PARAMS.breakLadder.levelWeeks; i++) weeksBefore.push(weekActual(addDays(monday, -7 * i)));
      // (a single run between two breaks is no level: the first break's return level counts)
      b.preLevel = Math.max(bestMean(weeksBefore), before ? before.step.factor * before.preLevel : 0);
      b.preLong = Math.max(longestOf(runs.filter(r => { const d = runDate(r); return d <= b.lastRun && d >= addDays(b.lastRun, -PARAMS.longRun.recentDays); })),
        declaredRun && declaredRun.date <= b.lastRun && daysBetween(declaredRun.date, b.lastRun) <= 14 ? declaredRun.km : 0);      // (two logged weeks say more than the declaration)
      b.monday = mondayOf(b.returnDate);
      b.weekIndex = weekIndexOf(b.returnDate);
      b.longKm = round1(Math.min(b.step.longFactor * b.preLong, b.step.longMaxMinutes ? b.step.longMaxMinutes * 60 / easyPace : Infinity));
    }
    /** The latest break whose return week is week k or an earlier one. */
    const breakAt = k => { for (let i = breaks.length - 1; i >= 0; i--) if (breaks[i].weekIndex <= k) return breaks[i]; return null; };
    const inBreakWindow = (d, field) => breaks.some(b => d >= b.monday && b.step[field] && d < addDays(b.returnDate, b.step[field]));

    // ---- protected windows
    const longWeekday = (weekLayout(days, { quality: 0 }).find(x => x.slot === 'long') || { weekday: 6 }).weekday;
    const tuneDates = allOut && level === 'runner' && PARAMS.tuneUp[goalKey]
      ? weeks.filter(w => w.tuneUp === true).map(w => addDays(w.start, longWeekday)) : [];
    const beforeRaceWithin = (d, gap) => [raceDate].concat(tuneDates).some(x => x && d <= x && daysBetween(d, x) <= gap);
    // ---- M1 illness and pain, M2 races: what each day allows, from what was known before it
    const dismissed = dismissedKeys(training);
    const illDates = illDatesOf(recoveryLogs);
    const pains = painData(allRuns, recoveryLogs, safety);
    const illMemo = new Map(), painMemo = new Map();
    const illOn = d => { if (!illMemo.has(d)) illMemo.set(d, illStateOn(d, illDates)); return illMemo.get(d); };
    const painOn = d => {
      if (!painMemo.has(d)) painMemo.set(d, d > addDays(today, PARAMS.readiness.painDays) ? null : painStateOn(d, pains));
      return painMemo.get(d);
    };
    const efforts = raceEfforts(runs, inputs.raced);          // logged races; planned tune-ups are added week by week
    const levelBefore = date => {
      const list = [];
      for (let i = 1; i <= PARAMS.weeklyGrowth.levelWeeks; i++) {
        const monday = addDays(mondayOf(date), -7 * i);
        list.push(monday >= mondayOf(today) ? weekKmFrom(monday) : weekActual(monday));
      }
      return bestMean(list);
    };
    /** M2: the week's share of the pre-race level, as km, after a race (Infinity when no race is near). */
    const raceWeekCap = start => {
      let cap = Infinity;
      for (const x of efforts) {
        if (raceDate && x.date === raceDate) continue;
        const n = daysBetween(x.date, start);
        if (n < 1) continue;
        const f = x.step.weekly[Math.floor((n - 1) / 7)];
        if (isNum(f)) { if (!isNum(x.level)) x.level = Math.max(levelBefore(x.date), baseKm); cap = Math.min(cap, f * x.level); }
      }
      return cap;
    };
    /** { rest, maxMin, noQuality, noLong, code } for a training day, or null: illness, pain, race recovery. */
    const limitMemo = new Map();
    const limitOf = d => {
      const H = PARAMS.health;
      let out = null;
      const add = x => {
        if (!out) { out = Object.assign({ rest: false, maxMin: Infinity, noQuality: false, noLong: false, code: null }, x); return; }
        if ((x.rest && !out.rest) || (!out.rest && (x.maxMin || Infinity) < out.maxMin)) out.code = x.code;
        out.rest = out.rest || !!x.rest; out.maxMin = Math.min(out.maxMin, isNum(x.maxMin) ? x.maxMin : Infinity);
        out.noQuality = out.noQuality || !!x.noQuality; out.noLong = out.noLong || !!x.noLong;
      };
      const ill = illOn(d);
      if (ill && ill.ill && d <= today) add({ rest: true, noQuality: true, noLong: true, code: 'illRest', health: true });
      else if (ill && d <= ill.until) add({ maxMin: daysBetween(ill.last, d) <= H.illFirstDays ? H.illFirstMinutes : H.illMinutes, noQuality: true, noLong: true, code: 'afterIllness', health: true });
      const pain = painOn(d);
      if (pain && pain.stage === 'stop' && d <= addDays(today, H.projectDays)) add({ rest: true, noQuality: true, noLong: true, code: 'painStop', health: true });
      else if (pain && pain.stage === 'rest') add({ rest: true, noQuality: true, noLong: true, code: 'painRest', health: true });
      else if (pain) add({ maxMin: pain.stage === 'red' && d <= today ? PARAMS.readiness.redEasyMinutes : H.returnMinutes, noQuality: true, noLong: true, code: 'recentPain', health: true });
      for (const x of efforts) {
        if (d <= x.date || (raceDate && x.date === raceDate)) continue;
        const n = daysBetween(x.date, d);
        const step = x.step.caps.find(c => n <= c[0]);
        if (step) add({ rest: step[1] === 0, maxMin: step[1] || Infinity, noQuality: true, noLong: step[1] <= 60, code: step[1] === 0 ? 'afterRaceRest' : 'afterRace' });
        if (n <= x.step.noQuality) add({ noQuality: true, code: out ? out.code : 'afterRace' });
      }
      return out;
    };
    const limitOn = d => { if (!limitMemo.has(d)) limitMemo.set(d, limitOf(d)); return limitMemo.get(d); };
    const easeMemo = new Map();
    const easeFrom = d => { if (!easeMemo.has(d)) easeMemo.set(d, d <= addDays(today, PARAMS.health.easeDays) ? painEaseFrom(d, pains) : null); return easeMemo.get(d); };
    const allOutDates = allRuns.filter(isAllOutRun).map(runDate).concat(isDateKey(inputs.attempted) ? [inputs.attempted] : [])
      .concat(allRuns.filter(r => dismissed.has('testRun:' + r.id)).map(runDate));      // (also after a "no": the day had a run when a test was due)
    const testBlocked = (d, gap) => beforeRaceWithin(d, gap) || (raceDate && d > raceDate)
      || tuneDates.some(x => d > x && daysBetween(x, d) < PARAMS.test.afterRaceGapDays)
      || inBreakWindow(d, 'noAllOutDays')
      || efforts.some(x => d > x.date && daysBetween(x.date, d) < x.step.noAllOut)
      || allOutDates.some(x => d > x && daysBetween(x, d) < PARAMS.test.allOutGapDays)                    // B3: one all-out test in 14 days
      || hardBefore(d, PARAMS.test.gapAfterHardDays)                                                       // D10, also for tests already set
      || (illOn(d) && d <= illOn(d).allOutUntil) || !!painOn(d) || easeFrom(d) !== null;

    // ---- the test (first test, or a re-test the runner scheduled)
    const fitness = Array.isArray(training.fitness) ? training.fitness.filter(e => isObject(e) && isNum(e.score)) : [];
    const test = isObject(plan.test) && typeof plan.test.sessionId === 'string' && isDateKey(plan.test.sessionId.slice(5)) ? plan.test : null;
    const purpose = test && test.purpose === 'retest' ? 'retest' : 'first';
    const testSince = test ? (isDateKey(test.setAt) ? test.setAt : plan.createdAt) : null;
    /** The longest run that counts for an all-out test on d: after a break only what was run since, or the ladder's long run. */
    const longestForTest = d => {
      const b = breaks.filter(x => x.returnDate <= d && daysBetween(x.returnDate, d) <= PARAMS.longRun.recentDays).pop();
      const now = longestBefore(d, PARAMS.longRun.recentDays);
      return b ? Math.min(now, Math.max(b.longKm, longestIn(b.returnDate, d))) : now;
    };
    /** The week an all-out test has to fit in: the typical week the plan was made from, later the best of the last three. */
    const weekForTest = () => {
      const recent = [1, 2, 3].map(i => weekActual(addDays(mondayOf(today), -7 * i)));
      return today < addDays(planStart, 28) ? Math.max(baseKm, recent[0]) : Math.max.apply(null, recent);
    };
    const found = test ? findTestRun(plan, allRuns, today) : { run: null, kind: null, problem: null };
    const storedTestDate = test ? test.sessionId.slice(5) : null;
    let status = 'active', testState = null, testDate = null, testKind = null, testPostponed = false, attempt = null, confirmAsk = null, missedDay = null;
    if (test) {
      const confirmed = level !== 'beginner' && fitness.some(e => e.at >= testSince);
      const swapped = test.kind === 'timeTrial' && !(allOut && timeTrialFits(Math.max(longestForTest(storedTestDate), longestForTest(today)), weekForTest(), ctx));
      // an ordinary easy run only counts as the test when the test is a talk test
      const talkIsTest = test.kind === 'talkTest' || swapped || level === 'beginner';
      if (found.run && found.kind === 'talkTest' && !talkIsTest && !found.asShown) found.run = null;
      testKind = found.run ? found.kind : talkIsTest ? 'talkTest' : 'timeTrial';
      // a talk test has no score to confirm: the logged run is enough; a time trial waits for the runner's approval.
      // Paces confirmed from a later race end the wait too.
      if (found.run && found.kind === 'talkTest') testState = 'done';
      else if (confirmed) testState = 'done';
      else if (found.run && found.kind === 'timeTrial') { testState = purpose === 'retest' ? 'done' : 'needsConfirm'; confirmAsk = testState === 'needsConfirm' ? 'result' : null; }
      else if (found.problem && testKind === 'timeTrial') testState = 'attempted';        // B3: it was run, the result is not usable
      else testState = 'pending';
      if (testState === 'attempted') {
        const tried = allRuns.filter(r => r.planSessionId === test.sessionId && runDate(r) <= today).sort((x, y) => runDate(y).localeCompare(runDate(x)))[0];
        if (tried) { attempt = { runId: tried.id, date: runDate(tried) }; testDate = attempt.date; }
      } else if (testState === 'done' || testState === 'needsConfirm') {
        testDate = found.run ? runDate(found.run) : storedTestDate < today && ranOn(storedTestDate) ? storedTestDate : null;
      } else {
        const allOutTest = testKind === 'timeTrial';
        const gap = !allOutTest ? 1 : purpose === 'retest' ? PARAMS.test.retestGapDays : PARAMS.test.raceGapDays;
        const blocked = d => (!allOutTest ? beforeRaceWithin(d, gap) || (raceDate && d > raceDate) || !!(limitOn(d) && limitOn(d).rest) : testBlocked(d, gap));
        /** B2: the day's readiness as the runner saw it: red postpones every test, yellow an all-out one. */
        const unready = d => { const l = levelOn(d, recoveryLogs, allRuns, safety); return l === 'red' || (allOutTest && l !== 'green'); };
        /** B3: a run on a test day that may have been the test (not answered "no", not another session's). */
        const ranAsTest = d => ((allByDate.get(d) || []).some(r => dismissed.has('testRun:' + r.id)) ? null
          : bestTestRun((allByDate.get(d) || []).filter(r => typeof r.planSessionId !== 'string' || r.planSessionId === test.sessionId)));
        let cur = storedTestDate, missed = 0;
        for (let i = 0; i < 20 && cur; i++) {
          const bad = cur <= today && unready(cur);
          const free = !blocked(cur);
          if (allOutTest && cur <= today && free && !bad) {
            const r = ranAsTest(cur);
            // what was shown that day decides: a talk test that was run is done (asked only for an all-out one)
            if (r && cur < today && inp.asShown !== true && missedDay === null) {
              const shown = shownOn(inp, cur);
              if (shown && shown.type === 'talkTest' && Number(r.movingSeconds) >= PARAMS.test.talkTestMinSeconds) { found.run = r; found.kind = testKind = 'talkTest'; testState = 'done'; testDate = cur; break; }
            }
            if (r && (missedDay === null || runKm(r) >= 4.9)) { attempt = { runId: r.id, date: cur }; missedDay = null; break; }
            // a day without any run: a run may still come in (a late sync, or logged later), so the runner is asked before it moves
            // (the days after it are still looked at: a test that had moved by then and was run is asked about, not this one)
            if (cur < today && !ranOn(cur) && !dismissed.has('testMissed:' + cur) && missedDay === null) missedDay = cur;
          }
          if (free && (cur > today || cur === today && !bad)) { testDate = cur; break; }
          if (cur === today && bad) testPostponed = true;
          if (free && !bad) missed += 1;                                   // a day on which it could have been run
          if (missed > PARAMS.test.maxReschedules) break;
          // a run on the day that was not the test ("no"): the next all-out day is two weeks away
          const denied = allOutTest && free && !bad && (allByDate.get(cur) || []).some(r => dismissed.has('testRun:' + r.id));
          const step = denied ? PARAMS.test.allOutGapDays : bad || !free ? (bad ? 3 : 1) : PARAMS.test.rescheduleGapDays[Math.min(missed - 1, 1)];
          // the runner answered on that day: the new one lies after it
          const said = [dismissed.get('testMissed:' + cur)].concat((allByDate.get(cur) || []).map(r => dismissed.get('testRun:' + r.id))).filter(isDateKey).sort().pop();
          const from = said && said >= addDays(cur, step) ? addDays(said, 1) : addDays(cur, step);
          const next = findTestDate({ from, to: addDays(from, (free ? PARAMS.test.windowDays : PARAMS.test.searchDays)), days, runs: runs.filter(r => runDate(r) < today), blocked });
          cur = next ? next.date : null;
        }
        if (attempt) {
          // B3: never rescheduled by itself. Unanswered for two weeks: the runner may choose a new day (proposal).
          testDate = attempt.date;
          if (daysBetween(attempt.date, today) > PARAMS.test.confirmDays) testState = 'givenUp';
          else { testState = 'needsConfirm'; confirmAsk = 'run'; }
        } else if (missedDay) {
          testDate = null;
          if (daysBetween(missedDay, today) > PARAMS.test.confirmDays) testState = 'givenUp';
          else { testState = 'needsConfirm'; confirmAsk = 'missed'; }
        } else if (!testDate) testState = 'givenUp';
      }
      if (testState === 'pending' && purpose === 'first') status = 'awaitingTest';
      if (testState === 'needsConfirm') status = 'awaitingTest';
      if (found.problem && (testState === 'pending' || testState === 'attempted')) events.push('testUnusable');
      if (confirmAsk === 'run') events.push('testConfirm');
      if (confirmAsk === 'missed') events.push('testMissed');
      if (testState === 'givenUp') events.push('testGivenUp');
      if (testPostponed) events.push('testPostponed');
      else if (testState === 'pending' && testDate !== storedTestDate) events.push('testRescheduled');
    }
    if (status === 'awaitingTest') events.push('awaitingTest');
    const testParams = d => (testKind !== 'timeTrial' ? {} : timeTrialParams(longestForTest(d), weekForTest(), ctx) || (d < today || ranOn(d) ? { short: true } : null));   // null: too much for the runner (after a break, or little was run)
    const testReasons = () => {
      const out = [];
      if (testDate !== storedTestDate && testState === 'pending') out.push({ code: testPostponed ? 'testPostponed' : 'testRescheduled', params: {} });
      if (test.kind === 'timeTrial' && testKind === 'talkTest') out.push({ code: allOut ? 'testTooLong' : 'screeningNotCleared', params: {} });
      if (purpose === 'retest') out.push({ code: 'retestChosen', params: {} });
      return out;
    };
    if (isRace && raceDate && today > raceDate) { status = 'finished'; events.push('finished'); }

    // ---- automatic re-test after a long break (one per break; the runner may choose the day or decline it)
    if (attempt) allOutDates.push(attempt.date);              // (a run that may have been the test, or whose record may still come in, keeps the automatic one away too)
    if (missedDay) allOutDates.push(missedDay);
    // an all-out test that had moved after an answer may have been run and not synced yet, even when the plan no longer waits for it
    if (test && test.kind === 'timeTrial' && testState !== 'pending') {
      const said = Array.from(dismissed.entries()).filter(([k, at]) => k.startsWith('testMissed:') && k.slice(11) >= storedTestDate && isDateKey(at) && at <= today).map(x => x[1]).sort().pop();
      if (said) allOutDates.push(said);
    }
    /** B3: something was run within 14 days before d on a day on which an all-out test was shown (an automatic one leaves no trace in the plan). */
    const shownTestNear = d => {
      if (d < today || inp.asShown === true) return false;
      const gap = PARAMS.test.allOutGapDays;
      return Array.from(allByDate.entries()).some(([x, list]) => x >= createdAt && x < d && x <= today && daysBetween(x, d) < gap
        && list.some(r => runKm(r) >= 4.5 && (typeof r.planSessionId !== 'string' || r.planSessionId === 'plan-' + x)) && (shownOn(inp, x) || {}).type === 'timeTrial');
    };
    const autoRetests = new Map();   // date -> break
    for (const b of breaks) {
      if (b.weekIndex < 0 && test && purpose === 'first') continue;       // the plan's own first test comes after it
      if (!b.step.retestAfterDays || level === 'beginner' || dismissed.has('retest:' + b.lastRun) || (test && test.key === 'retest:' + b.lastRun)) continue;
      if (fitness.some(e => e.at >= b.returnDate) || runs.some(r => runDate(r) >= b.returnDate && runDate(r) < today && (r.type === 'test5k' || r.type === 'race') && testProblem(r) === null)) continue;
      const layout = weekLayout(days, { quality: quality0(days, level, inputs.weeklyHours, false) });
      const qDays = layout.filter(x => /^q/.test(x.slot)).map(x => x.weekday);
      const usable = qDays.length ? qDays : layout.filter(x => x.slot !== 'rest' && x.slot !== 'long').map(x => x.weekday);
      for (let i = 0; i < 21; i++) {
        const d = addDays(b.returnDate, b.step.retestAfterDays + i);
        if (usable.includes(weekdayOf(d)) && !testBlocked(d, PARAMS.test.retestGapDays) && !shownTestNear(d) && !breaks.some(x => x !== b && x.returnDate > b.returnDate && d >= x.lastRun)) { autoRetests.set(d, b); break; }
      }
    }

    // ---- quality rules by date
    const raceEasy = [];             // { date, until } easy days after a planned tune-up (logged races: limitOn)
    /** B4 / D10: an all-out 5 km test follows on one of the next two days. */
    const testAhead = d => { for (let i = 1; i <= PARAMS.test.gapAfterHardDays; i++) { const x = addDays(d, i); if (autoRetests.has(x) || (x === testDate && testKind === 'timeTrial' && testState === 'pending')) return true; } return false; };
    /** Why no quality may be run on date d, or null. */
    const qualityBlock = d => {
      if (inBreakWindow(d, 'noQualityDays')) return 'afterBreak';
      if (raceDate && d > raceDate) return 'afterRace';
      if (raceEasy.some(x => d > x.date && d <= x.until)) return 'afterRace';
      if (raceDate && d < raceDate && daysBetween(d, raceDate) < PARAMS.raceSharpen.minDaysBefore) return 'beforeRace';
      if (testAhead(d)) return 'beforeTest';
      const limit = limitOn(d);
      if (limit && limit.noQuality) return ['illRest', 'painStop', 'painRest'].includes(limit.code) ? 'recentPain' : limit.code === 'afterRaceRest' ? 'afterRace' : limit.code;
      return null;
    };
    /** M1: after pain at most one fast session in the first ten days: one was already planned or run in them. */
    const painQuota = d => { const from = easeFrom(d); return from !== null && (keyDates.some(x => x >= from && x < d) || hardLogged.some(x => x >= from && x < d)); };
    const maxQuality = start => (breaks.some(b => addDays(start, 6) >= b.returnDate && start < addDays(b.returnDate, b.step.oneQualityDays)) ? 1 : [0, 2, 4, 6].some(i => easeFrom(addDays(start, i)) !== null) ? 1 : 9);

    const protectedDates = new Set();
    if (testDate) protectedDates.add(testDate);
    const doneElsewhere = new Map();          // session date -> the linked run of another day
    /** The session of date d as a spec id; sessions run on another day are done (B4). */
    const elsewhere = (d, id) => { const r = runElsewhere(id || 'plan-' + d, d); if (r) doneElsewhere.set(d, r); return r; };
    if (raceDate) protectedDates.add(raceDate);

    // ---- per-week planning
    const outWeeks = [];
    const sessionByDate = new Map();
    const keyDates = [];       // dates of kept key sessions, in order
    const targets = [];        // materialized training targets per week
    const raceLight = [];      // whether the week was lighter because of a race before it (M2)
    const mpDone = [], hmDone = [], hardWeek = [];       // M8: { date, km } of race-pace work, hard minutes per week
    const tuned = [];          // whether the tune-up race of the week is really planned
    const asked = [];          // km of the sessions each week asked for (races included; from the return date after a break)
    let peakTarget = 0;
    let lift = 1;              // 0.9: how far easy runs over what was asked lifted the stored volume (>= 1)
    const pendingMoves = new Map();
    const movedTo = new Map();
    let retestNext = null;     // fitness plans: next re-test due date
    if (!isRace && fitness.length) retestNext = addDays(fitness[fitness.length - 1].at, 7 * PARAMS.fitness.retestEveryWeeks);
    let walkPointer = 0, walkStepBack = 0, walkDone = 0;      // walkDone: the pointer after the week's days that are over
    const walkApplied = new Set();

    /**
     * The last comparable weeks before week k, newest first: { j, km, asked, target }. A completed lighter week
     * (recovery, taper, tune-up, race; >= 85 % of what it asked for) is left out; weeks before `from` (the return
     * week of a break) do not count. A week before the plan counts at least the typical week it was made from.
     */
    const comparables = (k, from, limit) => {
      const G = PARAMS.weeklyGrowth;
      const list = [];
      for (let j = k - 1; j >= Math.max(from, -limit) && list.length < limit; j--) {
        if (j < 0) {
          const monday = addDays(planStart, 7 * j);
          const km = preBreak && monday > mondayOf(preBreak.lastRun) ? preWeekKm(monday) : j === -1 ? weekActual(preStart) : baseKm > 0 ? baseKm : preWeekKm(monday);
          list.push({ j, km, asked: km, target: km });
          continue;
        }
        const km = weekKmFrom(weeks[j].start);
        const lighter = weeks[j].kind === 'recovery' || weeks[j].kind === 'taper' || weeks[j].kind === 'race' || tuned[j] === true || raceLight[j] === true;
        if (lighter && j !== from && isNum(asked[j]) && km >= G.completedShare * asked[j]) continue;      // (a return week always counts)
        if (lighter && j > Math.max(from, 0) && isNum(asked[j]) && asked[j] > 0 && isNum(targets[j]) && targets[j] > 0) {
          // an unfinished lighter week counts like the same share of the last full week
          const full = lastBuildTarget(j, weeks, targets, tuned, raceLight);
          if (full !== null && full > targets[j]) { list.push({ j, km: km / asked[j] * full, asked: full, target: full, scaled: true }); continue; }
        }
        list.push({ j, km, asked: isNum(asked[j]) ? asked[j] : km, target: isNum(targets[j]) ? targets[j] : null });
      }
      return list;
    };
    const grow = km => Math.max(PARAMS.weeklyGrowth.factor * km, km + PARAMS.weeklyGrowth.minStepKm);
    /** The hard cap of week k's volume from what was actually run: { cap, code, params } (contract §5.2). */
    const volumeCap = k => {
      const G = PARAMS.weeklyGrowth;
      const b = breakAt(k);
      const list = comparables(k, b ? b.weekIndex : -Infinity, G.levelWeeks);
      const pct = b ? Math.round(b.step.factor * 100) : 0;
      const ladderParams = b ? { days: b.days, n: b.days, pct } : {};
      if (b && (b.weekIndex === k || !list.length)) return { cap: b.step.factor * b.preLevel, code: b.ladder, params: ladderParams, ladder: b.ladder };
      if (!list.length) return { cap: Infinity };
      if (b && b.weekIndex < 0 && list[0].j < 0) {
        // B1 / M3: the plan starts right after a break (or inside one): the same ladder as in a plan
        const back = list.filter(x => x.j > b.weekIndex);
        const real = list[0].km;
        // (a return in the two weeks before the plan: those days were not planned, the ladder starts with the plan)
        if (!back.length || daysBetween(b.returnDate, planStart) <= 14) return { cap: Math.max(b.step.factor * b.preLevel, Math.min(real, b.preLevel)), code: b.ladder, params: ladderParams, ladder: b.ladder };
        return { cap: Math.max(grow(real), b.step.rebuild * real, Math.min(b.step.factor * b.preLevel, G.holdMax * bestMean(list.map(x => x.km)))), code: 'rebuild', params: { done: round1(real) }, rebuild: true };
      }
      const last = list[0];
      const done = last.asked > 0 ? last.km / last.asked : 1;
      const prev = isNum(last.target) ? last.target : last.asked;
      const level2 = bestMean(list.map(x => x.km));
      // 0.9.1: a light week steps back from the best week really run in the window (the bound of §14.1), the same week the
      // volume is regained to. Not from the level: weeks held at an earlier step back are in it, so each light week cut the
      // cut again and a runner who misses a fifth of the days spiralled down to a third of the plan.
      const best = Math.max.apply(null, list.map(x => x.km));
      // several light weeks in a row (an illness over two weeks): each one lowers where the next week starts
      let lightRow = 0;
      while (lightRow < list.length && list[lightRow].km < G.lightShare * level2) lightRow += 1;
      const floorShare = Math.max(G.lightFloorMin, G.lightFloor - G.lightFloorStep * Math.max(0, lightRow - 1));
      if (b && last.j === b.weekIndex && weekdayOf(b.returnDate) >= 2) {
        // a return in mid-week: the next week is the first full one at the same level
        return { cap: done >= G.lightShare ? prev : Math.max(grow(last.km), floorShare * best), code: b.ladder, params: ladderParams, ladder: b.ladder };
      }
      if (b && k - b.weekIndex <= 12 && prev < PARAMS.breakLadder.rebuildTo * b.preLevel) {
        const rate = k - b.weekIndex <= PARAMS.breakLadder.rebuildWeeks ? b.step.rebuild : G.factor;
        const cap = done >= G.completedShare ? Math.max(rate * last.km, grow(last.km), Math.min(prev, G.holdMax * level2)) : done >= G.lightShare ? Math.max(grow(last.km), Math.min(prev, G.holdMax * level2)) : Math.max(grow(last.km), floorShare * best);
        return { cap, code: 'rebuild', params: { done: round1(last.km) }, rebuild: true };
      }
      if (last.km <= 0 && level2 <= 0) return { cap: PARAMS.longRun.noHistoryKm, code: 'lightWeek', params: { done: 0 } };
      let out;
      if (done >= G.lightShare) {
        const hold = Math.min(prev, G.holdMax * level2);
        const light = done >= G.completedShare && list.slice(1).some(x => x.asked > 0 && x.km < G.lightShare * x.asked);
        const regain = light ? Math.min(G.lightRebuild * last.km, best) : 0;
        if (regain > Math.max(grow(last.km), hold)) return { cap: regain, code: 'lightWeek', params: { done: round1(last.km) } };
        out = { cap: Math.max(grow(last.km), hold), code: grow(last.km) >= hold ? 'volumeFollows' : 'volumeHold', params: { done: round1(last.km), asked: round1(last.asked) } };
      } else out = { cap: Math.max(grow(last.km), floorShare * best), code: 'lightWeek', params: { done: round1(last.km) } };
      if (novice && list.length > 1 && list[1].km > 0) {
        const ref2 = Math.max(list[1].km, floorShare * level2);
        const cap2 = Math.max(G.novice.factor * ref2, ref2 + 2 * G.minStepKm);
        if (cap2 < out.cap) out = { cap: cap2, code: 'novice', params: { done: round1(ref2) } };
      }
      return out;
    };

    // 0.9 (owner): how the runs of the week from `monday` went (effort 1-10, heart rate, feel) against what each day
    // asked for: { verdict: 'veryHard' | 'hard' | 'mixed' | 'easy' | 'light' | null, rated }. Only days before today count.
    const strainCap = hrCaps && isNum(hrCaps.easyMax) ? hrCaps.easyMax : null;
    const weekStrain = monday => {
      const S = PARAMS.strain;
      const n = { light: 0, easy: 0, hard: 0, veryHard: 0, rated: 0 };
      for (let i = 0; i < 7; i++) {
        const d = addDays(monday, i);
        if (d >= today) break;
        const s = sessionByDate.get(d);
        const rpe = s && SESSION_TYPES[s.type] ? SESSION_TYPES[s.type].rpe : null;
        for (const r of allByDate.get(d) || []) {
          const v = runStrain(r, rpe, strainCap);
          if (v) { n.rated += 1; n[v] += 1; }
        }
      }
      const tough = n.hard + n.veryHard;
      const verdict = !n.rated ? null
        : n.veryHard >= S.veryHardRuns || n.veryHard > 0 && 2 * tough >= n.rated ? 'veryHard'
          : tough > 0 && 2 * tough >= n.rated ? 'hard' : tough > 0 ? 'mixed' : n.light === n.rated ? 'light' : 'easy';
      return { verdict, rated: n.rated };
    };
    /**
     * 0.9: the effort of the week before week k on top of the volume cap. Hard runs hold the volume (no growth over the
     * last target), very hard ones take it down to holdFactor x it; easy runs over what was asked lift the stored
     * volume up to the cap of what was really run (1.10 x it). -> { cap, code, params } | { lift, code, params } | null
     */
    const effortRule = (k, v) => {
      if (k <= 0 || v.ladder || v.rebuild || !isFinite(v.cap)) return null;
      const last = comparables(k, -Infinity, 1)[0];
      if (!last || last.j !== k - 1) return null;
      const st = weekStrain(weeks[k - 1].start);
      const prev = isNum(last.target) ? last.target : last.asked;
      if (!(prev > 0)) return null;
      const params = { done: round1(last.km), asked: round1(last.asked) };
      // (0.9.1 review: one eased week at a time, then held, and never under floorShare of the plan's weekly km: heart rate
      // high on every run must not take the plan down 10 % a week for ever)
      const eased = outWeeks[k - 1] && Array.isArray(outWeeks[k - 1].reasons) && outWeeks[k - 1].reasons.some(r => r.code === 'effortEase');
      const floor = PARAMS.strain.floorShare * (isNum(inputs.weeklyKm) ? inputs.weeklyKm : 0);
      if (st.verdict === 'veryHard' && !eased) return { cap: Math.min(v.cap, Math.max(floor, PARAMS.strain.holdFactor * prev)), code: 'effortEase', params };
      if (st.verdict === 'veryHard') return { cap: Math.min(v.cap, Math.max(floor, prev)), code: 'effortHold', params };
      if (st.verdict === 'hard') return { cap: Math.min(v.cap, prev), code: 'effortHold', params };
      if (last.km < last.asked - 0.05 || ['recovery', 'taper', 'race'].includes(weeks[k - 1].kind)) return null;
      // all of what was asked: light runs, or easy ones over it, lift to the cap; unrated runs over it keep what was run
      const more = last.km > Math.max(prev, last.asked) + 0.05;
      if (st.verdict === 'light' || st.verdict === 'easy' && more) return { lift: v.cap, code: 'effortLift', params };
      if (st.verdict === null && more) return { lift: Math.min(v.cap, last.km), code: 'volumeFollows', params };
      return null;
    };

    const readinessToday = readiness({ recoveryLogs, runs: allRuns, today, session: null, assessment, safety });
    /** B2, C3, C4: today's session after the readiness check -> { session, softened }. Used for every day of the plan, the pre-week included. */
    function adjustToday(planned, d, where) {
      let session = planned, softened = null;
      const r = readiness({ recoveryLogs, runs: allRuns, today, session, assessment, safety });
      session.readiness = r;
      if (r.level !== 'green' && !ranOn(d)) {
        const fam = SESSION_TYPES[session.type].family;
        const extra = Object.assign({ date: d, id: session.id }, where);
        if (session.type === 'race') {
          if (r.level === 'red') session.reasons = session.reasons.concat([{ code: 'raceRed', params: {} }]);
        } else if (session.type === 'tuneUp') {
          // C3: no all-out effort when ill, in pain or worn out; low readiness alone only warns
          if (r.level === 'red' || r.reasons.some(x => ['recentIll', 'recentPain', 'runPainMild'].includes(x))) {
            softened = easyFrom(session, ctx, Object.assign(extra, { code: 'tuneUpPostponed' }), r.level);
            events.push('tuneUpDropped');
          }
        } else if (fam === 'test') {
          if (session.type === 'timeTrial' || r.level === 'red') {
            softened = easyFrom(session, ctx, Object.assign(extra, { code: 'testPostponed', maxKm: longestBefore(d, PARAMS.longRun.recentDays) }), r.level);
            events.push('testPostponed');
          }
        } else softened = soften(session, r, { choice: 'shorten' });
        if (softened) { softened.readiness = r; session = softened; }
      }
      session.readinessChoices = readinessChoices(session, r);
      return { session, softened };
    }

    // pre-week: only the first test can live there (R12)
    const preDays = [];
    if (testDate && testDate < planStart && testDate >= preStart) {
      const params = testParams(testDate);
      if (!params) testKind = 'talkTest';
      const s = buildSession(testKind, params || {}, ctx, { date: testDate, id: test.sessionId, phase: 'pre', slot: 'test', weekIndex: -1, reasons: testReasons() });
      sessionByDate.set(testDate, s);
      if (testDate >= today) projected.set(testDate, s.plannedKm);
      keyDates.push(testDate);
      if (testDate === today && status !== 'finished') {              // B2: the same readiness path as any other day
        const adjusted = adjustToday(s, testDate, { phase: 'pre', slot: 'test', weekIndex: -1 });
        sessionByDate.set(testDate, adjusted.session);
        projected.set(testDate, adjusted.session.plannedKm);
      }
    }
    if ((testDate && testDate < planStart) || (test && storedTestDate < planStart && storedTestDate >= preStart && testState !== 'done')) {
      for (let i = 0; i < 7; i++) {
        const d = addDays(preStart, i);
        if (d < plan.createdAt && d !== testDate) continue;
        const entry = dayEntry(d, d === testDate ? sessionByDate.get(d) : null);
        if (d === storedTestDate && d !== testDate && d <= today) entry.note = { code: testPostponed && d === today ? 'testPostponed' : missedDay ? 'testMissed' : 'testRescheduled', params: testDate ? { date: testDate } : {} };
        preDays.push(entry);
      }
    }

    /** The walk-to-run step for day d: with too few runs lately, the lighter steps before the 20 minutes again. */
    const walkStepFor = (p, d) => {
      const L = PARAMS.breakLadder;
      const step = Math.min(p, WALK_TO_RUN_STEPS - 1);
      if (walkStep(step).continuous < L.walkContinuousSeconds) return p;
      let n = 0;
      for (let i = 1; i <= L.walkRunDays; i++) { const x = addDays(d, -i); if (ranOn(x) || (x >= today && contKm.has(x))) n += 1; }
      if (n >= L.walkRuns) return p;
      let q = step;
      while (q > 0 && walkStep(q).continuous >= L.walkContinuousSeconds) q -= 1;
      return q;
    };
    /** Walk-to-run sessions of one week: the next unfinished NHS steps, in order, on the walk days (C6). */
    const walkWeekSpecs = start => {
      const map = new Map();
      const wds = walkDays(days);
      let due = 0, passed = 0, failedBefore = false;
      walkDone = walkPointer;
      for (let i = 0; i < 7; i++) {
        const d = addDays(start, i);
        let back = 0;
        for (const b of breaks) {
          if (b.returnDate !== d || walkApplied.has(b)) continue;
          walkApplied.add(b);
          back = Math.min(walkPointer, 3 * Math.ceil((b.days - PARAMS.breakLadder.continueMaxDays) / PARAMS.breakLadder.walkBackDays));
          walkPointer -= back;
          if (back > 0) { walkStepBack = back; if (d >= addDays(today, -7)) events.push('walkStepBack'); }
        }
        if (d >= today && !ranOn(d) && back > 0) walkDone = walkPointer;
        if (d === testDate) continue;
        const free = !(raceDate && (d >= addDays(raceDate, -1)));
        const lowFrequency = wds.includes(i) && free && walkStepFor(walkPointer, d) < walkPointer;
        if (lowFrequency) { walkPointer = walkStepFor(walkPointer, d); if (d >= today && !ranOn(d)) walkDone = walkPointer; }
        const step = Math.min(walkPointer, WALK_TO_RUN_STEPS - 1);
        const other = wds.includes(i) && free && !ranOn(d) ? runElsewhere('plan-' + d, d) : null;      // its run was logged on another day: shown as done
        if (other) {
          const st = walkStep(clamp(runDate(other) < d ? walkPointer - 1 : walkPointer, 0, WALK_TO_RUN_STEPS - 1));
          map.set(d, { type: 'runWalk', params: { week: st.week, run: st.run }, slot: 'runWalk', reasons: [], family: 'easy' });
        }
        const planned = wds.includes(i) && free && !other;
        if (planned) {
          const st = walkStep(step);
          const reasons = back > 0 || (walkStepBack > 0 && breaks.length && daysBetween(breaks[breaks.length - 1].returnDate, d) >= 0 && daysBetween(breaks[breaks.length - 1].returnDate, d) < 7)
            ? [{ code: 'stepBack', params: {} }] : lowFrequency ? [{ code: 'lowFrequency', params: {} }] : failedBefore ? [{ code: 'notCompleted', params: {} }] : [];
          map.set(d, { type: 'runWalk', params: { week: st.week, run: st.run }, slot: 'runWalk', reasons, family: 'easy' });
          contKm.set(d, st.continuous / ctx.easyPace);
          due += 1;
        }
        if (d < today || ranOn(d)) {
          const list = (runsByDate.get(d) || []);
          const ok = list.find(r => passesWalkStep(r, step) && (planned || (typeof r.planSessionId === 'string' && r.planSessionId !== (test && test.sessionId))
            || (passed < due && Number(r.movingSeconds) >= 0.95 * walkStep(step).total)));      // an unlinked run on another day makes up a missed session only at full length
          // a run on a red day was an easier step than planned: it does not move the plan on
          if (ok && levelOn(d, recoveryLogs, allRuns, safety) !== 'red') { walkPointer += 1; passed += 1; failedBefore = false; if (!planned) contKm.set(d, walkStep(step).continuous / ctx.easyPace); }
          else { if (planned && list.length) failedBefore = true; if (planned && !list.length) contKm.delete(d); if (planned && list.length) contKm.set(d, 0.5 * walkStep(step).continuous / ctx.easyPace); }
          walkDone = walkPointer;
        } else if (planned) { const o = overrideOn(d); if (!o || (o.kind !== 'skip' && o.kind !== 'rest')) walkPointer += 1; }
      }
      return map;
    };

    /** M8: what the work above easy may grow to this week, from what was really done (planned from today on). */
    const hardLimits = (k, start, target) => {
      const G = PARAMS.hardGrowth;
      const best = (list, rule) => Math.max(0, ...list.filter(x => x.date < start && x.date >= addDays(start, -rule.days)).map(x => x.km));
      const mp = best(mpDone, G.mp), hm = best(hmDone, G.hm);
      const weeksBack = hardWeek.slice(Math.max(0, k - G.weeks), k).filter(isNum);
      const floorMin = Math.max(G.startMinutes, isNum(target) ? G.startShare * target * ctx.easyPace / 60 : 0);
      return { MP: Math.max(G.mp.startKm, G.mp.factor * mp), HM: Math.max(G.hm.startKm, G.hm.factor * hm), minutes: Math.max(floorMin, weeksBack.length ? G.factor * Math.max.apply(null, weeksBack) + G.plusMinutes : 0) };
    };

    // weeksAhead (simulations only): lay out no more than that many weeks after the one of today
    const stopAt = Number.isInteger(inp.weeksAhead) && inp.weeksAhead >= 0 ? addDays(mondayOf(today), 7 * inp.weeksAhead + 6) : null;
    for (let k = 0; k < weeks.length; k++) {
      if (stopAt !== null && weeks[k].start > stopAt && k > 0) break;
      const w = weeks[k];
      const start = w.start, end = addDays(start, 6);
      let phase = w.phase, kind = w.kind;
      const walking = hasWalk && walkPointer < WALK_GRADUATED;
      if (walking && phase !== 'walkToRun') { phase = 'walkToRun'; if (kind === 'recovery') kind = 'build'; }
      const isW2R = phase === 'walkToRun';
      if (hasWalk && !isW2R && !walkEnd) walkEnd = start;
      // the tune-up race: only with cleared health questions, not after a break, and never a jump (M8)
      let tuneMeters = null, tuneWhy = null;
      if (w.tuneUp) {
        const spec = PARAMS.tuneUp[goalKey] || null;
        const date = addDays(start, longWeekday);
        if (!spec || level !== 'runner' || isW2R) tuneWhy = 'tuneUpDropped';
        else if (!allOut) tuneWhy = 'tuneUpDropped';
        else if (inBreakWindow(date, 'noTuneUpDays') || inBreakWindow(date, 'noAllOutDays')) tuneWhy = 'afterBreak';
        else if (limitOn(date) && (limitOn(date).noQuality || limitOn(date).rest)) tuneWhy = qualityBlock(date) || 'tuneUpDropped';
        else if (illOn(date) && date <= illOn(date).allOutUntil) tuneWhy = 'afterIllness';
        else if (easeFrom(date) !== null) tuneWhy = 'recentPain';
        else if (hardBefore(date, 1) && date >= today) tuneWhy = 'tuneUpDropped';
        else if (allOutDates.some(x => date > x && daysBetween(x, date) < PARAMS.test.afterRaceGapDays)) tuneWhy = 'afterRace';
        else {
          const longest = longestBefore(date, PARAMS.longRun.recentDays);
          const options = [spec.meters, 10000, 5000].filter((x, i, list) => x <= spec.meters && list.indexOf(x) === i);
          tuneMeters = options.find(x => measure('tuneUp', { meters: x }, ctx).raceKm <= PARAMS.tuneUpLimits.maxVsLongest * longest + 0.05) || null;
          if (!tuneMeters) tuneWhy = 'tuneUpTooLong';
        }
        if (tuneMeters === null && end >= today && isRace) events.push('tuneUpDropped');
      }
      tuned[k] = tuneMeters !== null;
      const weekReason = [];        // exactly one reason for the week's volume (M15)
      const weekReasons = [];
      const b = breakAt(k);
      let ladder = 'continue';
      let target = null;
      // a stored tune-up week leaves room for the race; without it the week is a normal build week
      const stored = !isNum(w.plannedKm) ? null : w.tuneUp && tuneMeters === null && PARAMS.tuneUp[goalKey] ? w.plannedKm + Math.min(w.plannedKm, PARAMS.tuneUp[goalKey].meters / 1000) : w.plannedKm;
      raceLight[k] = false;
      if (!isW2R && stored !== null) {
        const v = volumeCap(k);
        // 0.9: the stored volume as lifted by easy weeks before; the effort of last week holds, eases or lifts it
        const storedL = stored * lift;
        const er = kind === 'build' && !tuned[k] && !(b && k - b.weekIndex <= 12) ? effortRule(k, v) : null;
        if (er && isNum(er.cap) && er.cap < v.cap - 0.05) { v.cap = er.cap; v.code = er.code; v.params = er.params; }
        if (v.ladder) ladder = v.ladder;
        if (ladder === 'restartBase' && !['taper', 'race'].includes(kind)) phase = 'base';
        if (kind === 'recovery') {
          const prevBuild = lastBuildTarget(k, weeks, targets, tuned, raceLight);
          target = Math.min(storedL, PARAMS.recoveryWeek.factor * (prevBuild !== null ? prevBuild : stored / PARAMS.recoveryWeek.factor));
          weekReason.push({ code: 'recoveryWeek', params: {} });
          if (v.cap < target) { target = v.cap; if (v.ladder || v.code === 'lightWeek') weekReason[0] = { code: v.code, params: v.params }; }
        } else if (kind === 'taper' || kind === 'race') {
          // M4: the taper follows the volume that was really run in the last weeks, not the planned peak
          const recent = comparables(k, b ? b.weekIndex : -Infinity, 6).map(x => x.km);
          const peak = Math.min(peakTarget || storedL, recent.length ? Math.max.apply(null, recent) : Infinity);
          const f = taperFactorFor(goalKey, weeks, k, raceDate);
          target = Math.min(storedL, f * peak, recent.length ? grow(Math.max.apply(null, recent.slice(0, 3))) : Infinity, v.ladder || v.rebuild ? v.cap : Infinity);
          weekReason.push({ code: kind === 'race' ? 'raceWeek' : 'taper', params: { pct: peakTarget ? Math.round(target / peakTarget * 100) : Math.round(f * 100) } });
          if (v.ladder) { target = Math.min(target, f * v.cap); weekReason[0] = { code: v.code, params: v.params }; }
          // 0.9.1: a taper after an unfinished week is no bigger than that week allows (held, or 1.10 x what was run)
          else if ((v.code === 'lightWeek' || v.code === 'volumeHold') && v.cap < target - 0.05) target = v.cap;
        } else {
          target = storedL;
          // a tune-up week leaves room for its race also when the runner is below the stored volume
          if (tuned[k] && isNum(v.cap) && v.cap < stored + tuneMeters / 1000) target = Math.min(stored, Math.max(0.5 * v.cap, v.cap - tuneMeters / 1000));
          if (v.cap < target - 0.05) { target = v.cap; weekReason.push({ code: v.code, params: v.params }); }
          else if (er && isNum(er.lift) && Math.min(er.lift, stored * PARAMS.strain.maxLift) > target + 0.05) {
            target = Math.min(er.lift, stored * PARAMS.strain.maxLift);
            weekReason.push({ code: er.code, params: er.params });
          }
        }
        // M2: the weeks after a race come back step by step; M6: a serious health "yes" caps the volume and stops its growth
        const raceCap = raceWeekCap(start);
        if (raceCap < target - 0.05) {
          target = raceCap; raceLight[k] = true;
          weekReason.splice(0, 9, { code: 'afterRaceWeek', params: {} });
        }
        if (doctorCap && doctorCap.km < target - 0.05) { target = doctorCap.km; weekReason.splice(0, 9, { code: 'healthCap', params: {} }); }
        target = Math.max(Math.min(stored, 1), target >= 10 ? floor05(target) : Math.floor(target * 10 + 1e-9) / 10);
        if (kind === 'build' && !tuned[k]) lift = Math.max(1, Math.min(PARAMS.strain.maxLift, target / stored));
        if (weekReason.length && weekReason[0].params) weekReason[0] = { code: weekReason[0].code, params: Object.assign({}, weekReason[0].params, { target, planned: stored }) };
      }
      if (ladder !== 'continue' && b && b.weekIndex === k && (start === mondayOf(today) || addDays(start, 7) === mondayOf(today))) events.push(ladder);
      targets[k] = target;

      // sessions of the week
      const longTarget = target;            // the long run is sized from the week's first target: refitting the days never shrinks it in a spiral
      // 0.9: a lifted week lifts its long run the same way (the caps of the recent longest run still hold)
      const longW = lift > 1.001 && isNum(w.plannedLongKm) ? Object.assign({}, w, { plannedLongKm: round1(w.plannedLongKm * lift) }) : w;
      const planSessions = () => (isW2R ? { byDate: walkWeekSpecs(start), weekReasons: [], longKm: null, retestPlaced: null, tuneUp: null } : planWeekSessions({
        longTarget, w: longW, k, phase, kind, target, ladder, start, goalKey, level, days, ctx, caps, inputs, weeks, raceDate, allOut, intensity, habit,
        longestBefore, loggedLongBefore, longestIn, cadence, retestNext, testDate, test, testKind, testReasons, testParams, status, events, today,
        autoRetests, qualityBlock, maxQuality: maxQuality(start), maxQualityWhy: [0, 2, 4, 6].some(i => easeFrom(addDays(start, i)) !== null) ? 'recentPain' : 'afterBreak', testBlocked, shownTestNear, tuneMeters, tuneWhy, easyMaxMin, keyDates, limits: hardLimits(k, start, target),
        rebreak: b && k - b.weekIndex <= 12 && (b.weekIndex === k || !isNum(targets[k]) || targets[k] < PARAMS.breakLadder.rebuildTo * b.preLevel) ? b : null
      }));
      let daySpecs = planSessions();
      // what the running days can hold under the session caps is the honest target of the week
      for (let guard = 0; guard < 3 && !isW2R && isNum(target) && kind !== 'race'; guard++) {
        let fit = 0;
        for (const sp of daySpecs.byDate.values()) fit += measure(sp.type, sp.params, ctx).km;
        if (fit >= 0.92 * target) break;
        target = Math.max(1, target >= 10 ? Math.ceil(fit * 2 - 1e-9) / 2 : Math.ceil(fit * 10 - 1e-9) / 10);
        targets[k] = target;
        daySpecs = planSessions();                 // the quality caps follow the real volume
        if (weekReason[0] && weekReason[0].params && 'target' in weekReason[0].params) weekReason[0] = { code: weekReason[0].code, params: Object.assign({}, weekReason[0].params, { target }) };
        else if (!weekReason.length && !daySpecs.tuneUp) weekReason.push({ code: 'fitsDays', params: { target, planned: stored } });
      }
      if (!isW2R && isNum(target) && kind === 'build' && !tuned[k]) peakTarget = Math.max(peakTarget, target);
      if (isW2R) {
        if (testDate && testDate >= start && testDate <= end) daySpecs.byDate.set(testDate, { type: testKind, params: {}, slot: 'test', reasons: testReasons(), family: 'test', id: test.sessionId });
        if (raceDate && raceDate >= start && raceDate <= end) daySpecs.byDate.set(raceDate, { type: 'race', params: { meters: GOALS[goalKey] }, slot: 'race', reasons: allOut ? [] : [{ code: 'screeningNotCleared', params: {} }], family: 'race' });
        if (walkPointer >= WALK_GRADUATED) weekReasons.push({ code: 'graduated', params: {} });
        if (walkStepBack > 0 && b && b.weekIndex === k) weekReason.push({ code: 'stepBack', params: {} });
      }
      if (daySpecs.tuneUp) {
        if (daySpecs.tuneUp.date >= today && !ranOn(daySpecs.tuneUp.date)) { efforts.push({ date: daySpecs.tuneUp.date, km: daySpecs.tuneUp.meters / 1000, runId: null, step: raceStep(daySpecs.tuneUp.meters / 1000), unusual: false, planned: true }); limitMemo.clear(); }
        protectedDates.add(daySpecs.tuneUp.date);
        if (daySpecs.tuneUp.date >= today || ranOn(daySpecs.tuneUp.date)) raceEasy.push({ date: daySpecs.tuneUp.date, until: addDays(daySpecs.tuneUp.date, PARAMS.tuneUpLimits.easyDaysAfter[daySpecs.tuneUp.meters] || 6) });
      }
      if (daySpecs.testSwapped) testKind = 'talkTest';
      if (daySpecs.retestPlaced) retestNext = addDays(daySpecs.retestPlaced, 7 * PARAMS.fitness.retestEveryWeeks);
      if (retestNext && fitness.length) {
        const newer = fitness.filter(e => e.at >= start && e.at <= end);
        if (newer.length) retestNext = addDays(newer[newer.length - 1].at, 7 * PARAMS.fitness.retestEveryWeeks);
      }
      weekReasons.push.apply(weekReasons, daySpecs.weekReasons);

      // overrides, booked sessions, pending moves. Races and tests are never displaced (M13).
      const final = new Map();
      const notes = new Map();
      const isFixed = d => { const sp = daySpecs.byDate.get(d); return !!sp && (sp.family === 'race' || sp.family === 'test'); };
      for (let i = 0; i < 7; i++) {
        const d = addDays(start, i);
        if (!pendingMoves.has(d)) continue;
        const moved = pendingMoves.get(d);
        pendingMoves.delete(d);
        if (!isFixed(d)) { final.set(d, moved); movedTo.set(d, moved); }
      }
      for (let i = 0; i < 7; i++) {
        const d = addDays(start, i);
        let spec = daySpecs.byDate.get(d) || null;
        if (!spec) continue;
        const o = overrideOn(d);
        const goalRace = spec.type === 'race';
        if (o && !goalRace) {
          if (o.kind === 'skip' || o.kind === 'rest') { notes.set(d, { code: o.kind === 'skip' ? 'skipped' : 'rest', params: {} }); continue; }
          if (o.kind === 'move' && isDateKey(o.to) && o.to !== d) {
            const refused = moveProblem({ spec, from: d, to: o.to, weekStart: start, raceDate, testDate, tuneDates, planStart, lastDay, isFixed });
            if (refused) {
              notes.set(d, { code: 'moveRefused', params: { date: o.to, reason: refused } });
              if (d >= addDays(today, -7)) events.push('moveRefused');
            } else {
              const moved = Object.assign({}, spec, { id: spec.id || 'plan-' + d, reasons: spec.reasons.concat([{ code: 'override', params: {} }]), movedFrom: d });
              notes.set(d, { code: 'moved', params: { date: o.to } });
              if (o.to <= end) { if (final.has(o.to)) notes.set(o.to, { code: 'displaced', params: {} }); final.set(o.to, moved); movedTo.set(o.to, moved); }
              else pendingMoves.set(o.to, moved);
              continue;
            }
          }
          if (o.kind === 'easy' && SESSION_TYPES[spec.type].family !== 'easy') spec = toEasySpec(Object.assign({}, spec, { minutes: Math.min(PARAMS.readiness.redEasyMinutes, buildSession(spec.type, spec.params, ctx, {}).plannedMinutes) }), ctx, 'override');
          if (o.kind === 'shorten') spec = Object.assign({}, spec, { shorten: true, reasons: spec.reasons.concat([{ code: 'override', params: {} }]) });
        }
        if (!final.has(d)) final.set(d, spec);
        else notes.set(d, { code: 'displaced', params: {} });
      }
      for (const [d, p] of booked) {
        if (d >= start && d <= end && final.has(d) && SESSION_TYPES[final.get(d).type].family !== 'race') {
          final.delete(d); notes.set(d, { code: 'booked', params: { templateId: p.templateId } });
        }
      }
      // the day of a missed or postponed test stays free: its session id belongs to the test
      if (test && testDate !== storedTestDate && storedTestDate >= start && storedTestDate <= end && storedTestDate <= today && testState !== 'done' && final.has(storedTestDate)
        && SESSION_TYPES[final.get(storedTestDate).type].family !== 'race') {
        final.delete(storedTestDate);
        notes.set(storedTestDate, { code: testPostponed && storedTestDate === today ? 'testPostponed' : missedDay ? 'testMissed' : 'testRescheduled', params: testDate ? { date: testDate } : {} });
      }
      // ---- B4, M1, M2: what was really run, and what the day allows
      const doneSpecs = new Map();          // sessions run on another day: shown as done, never prescribed again
      for (const d of Array.from(final.keys())) {
        const sp = final.get(d);
        if (sp.family === 'race' || (sp.family === 'test' && test && sp.id === test.sessionId) || ranOn(d) && (allByDate.get(d) || []).some(r => r.planSessionId === (sp.id || 'plan-' + d))) continue;
        const r = elsewhere(d, sp.id);
        if (r) { doneSpecs.set(d, Object.assign({}, sp, { doneOn: runDate(r), runId: r.id })); final.delete(d); }
      }
      let dayLimits = false;
      let healthLost = 0;                   // km taken away by illness or pain: the week was still lighter than asked (volume rules)
      const sizeNow = sp => { const x = measure(sp.type, sp.params, ctx); return x.km + (x.raceKm || 0); };
      for (const d of Array.from(final.keys()).sort()) {
        const sp = final.get(d);
        if (sp.family === 'race' || (sp.family === 'test' && !(limitOn(d) && limitOn(d).rest))) continue;       // (a test moved onto an ill day is off as well)
        const before = sizeNow(sp);
        // a session moved over from before a break is no bigger than the ladder allows now
        const br = sp.movedFrom ? breaks.filter(x => x.returnDate <= d && x.returnDate >= sp.movedFrom).pop() : null;
        if (br) {
          const capKm = Math.max(1, br.longKm, PARAMS.longRun.recentFactor * longestIn(br.returnDate, d));
          if (before > capKm) final.set(d, toEasySpec(Object.assign({}, sp, { minutes: PARAMS.actual.longEasyMinutes, maxKm: capKm }), ctx, 'afterBreak'));
        }
        const limit = limitOn(d);
        if (!limit) continue;
        dayLimits = true;
        if (limit.rest && !ranOn(d)) {
          final.delete(d);
          notes.set(d, { code: limit.code, params: {} });
          if (limit.health) healthLost += before;
          continue;
        }
        if (isW2R) continue;
        const now = final.get(d);
        const maxMin = limit.rest ? PARAMS.readiness.redEasyMinutes : limit.maxMin;
        const code = limit.code === 'illRest' ? 'afterIllness' : ['painStop', 'painRest'].includes(limit.code) ? 'recentPain' : limit.code === 'afterRaceRest' ? 'afterRace' : limit.code;
        const min = measure(now.type, now.params, ctx).min;
        if ((now.family === 'long' && limit.noLong) || (now.family === 'quality' && limit.noQuality) || (now.type === 'hillSprints' && limit.noQuality)) {
          final.set(d, toEasySpec(Object.assign({}, now, { minutes: Math.min(maxMin, 60, min), maxKm: now.family === 'long' ? Math.min(0.6 * before, maxMin * 60 / ctx.easyPace) : maxMin * 60 / ctx.easyPace }), ctx, code));
        } else if (min > maxMin) {
          const km = Math.max(1, niceFloor(maxMin * 60 / ctx.easyPace));
          const reasons = now.reasons.concat([{ code, params: {} }]);
          if (now.family === 'long') final.set(d, Object.assign({}, now, { type: 'long', params: isNum(now.params.min) ? { min: Math.floor(maxMin) } : { km }, reasons }));
          else if (isNum(now.params.min)) final.set(d, Object.assign({}, now, { params: { min: Math.max(10, Math.floor(maxMin)) }, reasons }));
          else final.set(d, Object.assign({}, now, { type: 'easy', params: { km }, reasons }));
        }
        if (limit.health) healthLost += Math.max(0, before - sizeNow(final.get(d)));
      }
      for (const d of Array.from(final.keys()).sort()) {
        const sp = final.get(d);
        const before = sizeNow(sp);
        // a long run on top of one of the last two days becomes easy
        if (sp.family === 'long') {
          const A = PARAMS.actual;
          for (let i = 1; i <= A.longDays; i++) {
            const x = addDays(d, -i);
            const ran = Math.min(60, longestOf(allByDate.get(x) || []));      // (also a run too fast to be believed as training: the legs were used)
            const was = sessionByDate.get(x) || (final.get(x) ? { plannedKm: sizeNow(final.get(x)) } : null);
            const linkedLong = (allByDate.get(x) || []).some(r => r.type === 'long');
            const planned = was ? was.plannedKm : 0;
            if (ran < 3 || !((ran >= A.longSimilar * before && (linkedLong || ran > 1.15 * planned + 0.5)) || (ran >= 0.95 * before && ran > planned + 0.3))) continue;
            final.set(d, toEasySpec(Object.assign({}, sp, { minutes: A.longEasyMinutes, maxKm: 0.5 * before }), ctx, 'recentLong'));
            break;
          }
        }
      }
      // B4: more was run than the week asked for: the rest of it is trimmed (easy runs first, then the fast one, then the long run)
      if (!isW2R && isNum(target) && start <= today) {
        const raceDay = daySpecs.tuneUp ? daySpecs.tuneUp.date : raceDate && raceDate >= start && raceDate <= end ? raceDate : null;
        // a run linked to a session of the week before (or after) belongs to that week
        const otherWeek = r => { const x = typeof r.planSessionId === 'string' ? r.planSessionId.slice(5) : ''; return isDateKey(x) && (x < start || x > end) && Math.abs(daysBetween(x, runDate(r))) <= PARAMS.actual.linkDays; };
        const ranKm = d => (d === raceDay ? 0 : sum((runsByDate.get(d) || []).filter(r => !otherWeek(r)).map(runKm)));
        const limitKm = Math.max(PARAMS.actual.weekSlack * target, target + PARAMS.actual.weekSlackKm);
        const trimmed = (from, doneKm) => {
          const list = Array.from(final.keys()).filter(d => d >= from && !(from === today && d === today && ranOn(d)) && !['race', 'test'].includes(final.get(d).family)).map(d => ({ d, sp: final.get(d), km: sizeNow(final.get(d)) }))
            .concat(from < today ? Array.from(doneSpecs.keys()).filter(d => d >= from && doneSpecs.get(d).doneOn >= from).map(d => ({ d, sp: doneSpecs.get(d), km: sizeNow(doneSpecs.get(d)) })) : [])      // (not run yet on that day)
            .sort((a, b) => a.d.localeCompare(b.d));
          let over = doneKm + sum(list.map(x => x.km)) - limitKm;
          const out = new Map();
          if (over <= 0.05) return out;
          const rank = sp => (sp.family === 'easy' ? 0 : sp.family === 'quality' ? 1 : 2);
          for (const x of list.slice().sort((a, b) => rank(a.sp) - rank(b.sp) || b.d.localeCompare(a.d))) {
            if (over <= 0.05) break;
            const floorKm = x.sp.family === 'long' && doneKm < target ? 0.6 * x.km : 0;
            let km = Math.max(floorKm, x.km - over);
            if (km < Math.min(2.5, 0.5 * x.km)) km = 0;
            over -= x.km - km;
            out.set(x.d, km);
          }
          return out;
        };
        const apply = (d, km) => {
          const sp = final.get(d);
          if (!sp) return;
          if (km <= 0) { final.delete(d); notes.set(d, { code: 'weekDone', params: {} }); return; }
          const reasons = sp.reasons.concat([{ code: 'weekDone', params: {} }]);
          const size = Math.max(1, niceFloor(km));
          const yesterday = Math.max(maxOn.get(addDays(d, -1)) || 0, 0);
          if (sp.family === 'long' && yesterday >= PARAMS.actual.longSimilar * size && yesterday >= 3) final.set(d, toEasySpec(Object.assign({}, sp, { minutes: PARAMS.actual.longEasyMinutes, maxKm: 0.6 * size }), ctx, 'weekDone'));
          else if (sp.family === 'long') final.set(d, Object.assign({}, sp, { type: 'long', params: isNum(sp.params.min) ? { min: Math.max(10, Math.floor(size * ctx.easyPace / 60)) } : { km: size }, reasons }));
          else if (isNum(sp.params.min) && sp.family === 'easy') final.set(d, Object.assign({}, sp, { params: { min: Math.max(10, Math.floor(size * ctx.easyPace / 60)) }, reasons }));
          else final.set(d, Object.assign({}, sp, { type: 'easy', family: 'easy', params: { km: size }, reasons }));
        };
        let doneKm = 0;                     // (a session of this week run on the days before it counts already)
        for (let i = 1; i <= 2; i++) for (const r of runsByDate.get(addDays(start, -i)) || []) { const x = typeof r.planSessionId === 'string' ? r.planSessionId.slice(5) : ''; if (x >= start && x <= end) doneKm += runKm(r); }
        for (let i = 0; i < 7; i++) {
          const d = addDays(start, i);
          if (d > today) break;
          if (d === today) { trimmed(today, doneKm + ranKm(today)).forEach((km, x) => { if (!(x === today && ranOn(x))) apply(x, km); }); break; }
          if (final.has(d) && !ranOn(d)) { const cut = trimmed(d, doneKm); if (cut.has(d)) apply(d, cut.get(d)); }      // as it was shown on that day
          doneKm += ranKm(d);
        }
      }
      // spacing repair (>= 48 h between key sessions; races and tests protected; no hard session 3 days before the goal race)
      const bookedKeys = Array.from(booked.values()).filter(p => BOOKED_KEY_TEMPLATES.includes(p.templateId)).map(p => p.date);
      const ordered = Array.from(final.keys()).sort();
      for (const d of ordered) {
        const fam = SESSION_TYPES[final.get(d).type].family;
        if (SESSION_TYPES[final.get(d).type].key && (fam === 'race' || fam === 'test')) keyDates.push(d);
      }
      let converted = false;
      for (const d of ordered) {
        const spec = final.get(d);
        const st = SESSION_TYPES[spec.type];
        if (!st.key || st.family === 'race' || st.family === 'test') continue;
        const conflict = keyDates.some(x => x !== d && Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays)
          || Array.from(protectedDates).some(x => x !== d && Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays)
          || bookedKeys.some(x => x !== d && Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays)
          || hardBefore(d, PARAMS.spacing.keyMinDays - 1);                  // B4: a hard run the day before, planned or not
        const block = conflict ? 'keySpacing' : painQuota(d) ? 'recentPain' : qualityBlock(d);
        if (!block) { keyDates.push(d); continue; }
        converted = true;
        if (st.family === 'long') final.set(d, { type: 'long', params: { km: spec.params.km }, slot: spec.slot, id: spec.id, movedFrom: spec.movedFrom, family: 'long', reasons: spec.reasons.concat([{ code: block, params: {} }]) });
        else final.set(d, toEasySpec(Object.assign({}, spec, { minutes: Math.min(block === 'recentPain' ? 40 : 60, buildSession(spec.type, spec.params, ctx, {}).plannedMinutes),
          maxKm: Math.min(longestBefore(d, 30), isNum(daySpecs.longKm) ? daySpecs.longKm - 0.5 : Infinity) }), ctx, block));
      }

      // hard sessions that became easy runs (or were softened today) may leave a run next to the long run as the
      // second longest: shorten it
      const longAt = ordered.find(d => SESSION_TYPES[final.get(d).type].family === 'long') || null;
      const sizeAt = d => { const sp = final.get(d); const x = measure(sp.type, sp.params, ctx); return x.km + (x.raceKm || 0); };
      const shortenNearLong = override => {
        if (!longAt) return;
        const far = ordered.filter(d => Math.abs(daysBetween(d, longAt)) >= 3);
        if (!far.length) return;
        const farMax = Math.max(0, ...far.map(d => (override && d in override ? override[d] : sizeAt(d))));
        for (const d of ordered) {
          const sp = final.get(d);
          if (d === longAt || d < today || Math.abs(daysBetween(d, longAt)) >= 3 || sp.family !== 'easy' || !(sizeAt(d) > farMax)) continue;
          if (isNum(sp.params.km)) final.set(d, Object.assign({}, sp, { type: 'easy', params: { km: Math.max(1, niceFloor(farMax - 0.1)) } }));
          else if (isNum(sp.params.min)) final.set(d, Object.assign({}, sp, { params: { min: Math.max(10, Math.floor((farMax - 0.1) * ctx.easyPace / 60)) } }));
        }
      };
      // an easy run the runner skipped (or moved out of the week) takes easy minutes away as well
      for (let guard = 0; guard < 4 && !isW2R; guard++) {      // the last hard session of the week gives way (the same on every later day)
        const parts = Array.from(final.keys()).map(d => { const sp = final.get(d), x = measure(sp.type, sp.params, ctx); return { d, min: x.min, hard: x.hard, fam: sp.family }; }).filter(x => x.fam !== 'race' && x.fam !== 'test');
        if (sum(parts.map(x => x.hard)) <= (1 - PARAMS.easyShareMin) * sum(parts.map(x => x.min)) + 0.5) break;
        const pick = parts.filter(x => x.hard > 0).sort((x, y) => y.d.localeCompare(x.d))[0];
        if (!pick) break;
        const sp = final.get(pick.d), reasons = sp.reasons.concat([{ code: 'easyShare', params: {} }]);
        if (sp.family === 'long') final.set(pick.d, Object.assign({}, sp, { type: 'long', params: { km: sp.params.km }, reasons }));
        else final.set(pick.d, toEasySpec(Object.assign({}, sp, { minutes: pick.min, maxKm: isNum(daySpecs.longKm) ? daySpecs.longKm - 0.5 : longestBefore(pick.d, 30) }), ctx, 'easyShare'));
        converted = true;
      }
      if (converted || dayLimits) shortenNearLong(null);
      const dayList = [];
      // a session softened today takes easy minutes away: later hard sessions of the week give way (easy share >= 75 %)
      const restoreShare = (day, built) => {
        for (let guard = 0; guard < 4; guard++) {
          const parts = dayList.filter(e => e.session).map(e => ({ min: e.session.plannedMinutes, hard: e.session.hardMinutes || 0, fam: SESSION_TYPES[e.session.type].family }))
            .concat([{ min: built.plannedMinutes, hard: built.hardMinutes || 0, fam: SESSION_TYPES[built.type].family }])
            .concat(ordered.filter(d => d > day).map(d => { const sp = final.get(d), x = measure(sp.type, sp.params, ctx); return { d, min: x.min, hard: x.hard, fam: sp.family }; }))
            .filter(x => x.fam !== 'race' && x.fam !== 'test');
          const total = sum(parts.map(x => x.min));
          if (sum(parts.map(x => x.hard)) <= (1 - PARAMS.easyShareMin) * total) return;
          const pick = parts.filter(x => x.d && x.hard > 0).sort((x, y) => y.hard - x.hard)[0];
          if (!pick) return;
          const sp = final.get(pick.d);
          const reasons = sp.reasons.concat([{ code: 'easyShare', params: {} }]);
          if (sp.family === 'long') final.set(pick.d, Object.assign({}, sp, { type: 'long', params: { km: sp.params.km }, reasons }));
          else final.set(pick.d, toEasySpec(Object.assign({}, sp, { minutes: pick.min, maxKm: isNum(daySpecs.longKm) ? daySpecs.longKm - 0.5 : longestBefore(pick.d, 30) }), ctx, 'easyShare'));
        }
      };

      // walk to run: whatever was moved or skipped, the steps still to come keep their order (C6)
      if (isW2R) {
        let p = walkDone;
        const ahead = Array.from(final.keys()).sort().filter(d => final.get(d).type === 'runWalk' && d >= today && !ranOn(d));
        for (const d of ahead) {
          p = walkStepFor(p, d);
          const st = walkStep(Math.min(p, WALK_TO_RUN_STEPS - 1));
          final.set(d, Object.assign({}, final.get(d), { params: { week: st.week, run: st.run } }));
          contKm.set(d, st.continuous / ctx.easyPace);
          p += 1;
        }
        if (end >= today) walkPointer = p;
      }

      // build sessions and day entries
      for (let i = 0; i < 7; i++) {
        const d = addDays(start, i);
        const spec = final.get(d) || null;
        let session = null;
        if (spec) {
          const reasons = spec.reasons.slice();
          if (spec.type === 'race') {
            // C1 / C5: after a break or with little training the race may be out of reach
            // (a longest run declared in setup says little two weeks later: what was logged and is planned counts)
            const declaredNow = declaredRun && daysBetween(declaredRun.date, today) <= 14;
            const longest = Math.max(hasWalk ? longestBefore(d, 42) : longestScan(addDays(d, -42), d, 0), declaredNow && declaredRun.date >= addDays(d, -42) ? declaredRun.km : 0);
            const raceKm = GOALS[goalKey] / 1000;
            if (d >= today && longest < PARAMS.longRun.raceShareMin[goalKey] * raceKm - 0.05 && level !== 'beginner' || d >= today && longest < 0.9 * PARAMS.longRun.raceShareMin[goalKey] * raceKm) { reasons.push({ code: 'raceNotReady', params: {} }); events.push('raceAtRisk'); }
            else if (d >= today && longest < PARAMS.longRun.raceShareWarn * raceKm) reasons.push({ code: 'raceTough', params: { km: round1(longest) } });
          }
          session = buildSession(spec.type, spec.params, ctx, { date: d, id: spec.id || 'plan-' + d, phase, slot: spec.slot, weekIndex: k, reasons });
          if (spec.movedFrom) session.movedFrom = spec.movedFrom;
          if (spec.type === 'race' || spec.type === 'tuneUp') session.race = raceInfo(spec.params.meters, assessment, training, level, locale, zones, saidYes);
          if (spec.shorten) session = soften(session, { level: 'yellow', reasons: ['override'] }, { choice: 'shorten' });
          if (d === today && status !== 'finished') {
            const adjusted = adjustToday(session, d, { phase, slot: session.slot, weekIndex: k });
            if (adjusted.softened) { restoreShare(d, adjusted.session); shortenNearLong({ [d]: adjusted.session.plannedKm }); }
            session = adjusted.session;
          }
          sessionByDate.set(d, session);
          if (d >= today) projected.set(d, session.plannedKm);
        }
        if (!session && doneSpecs.has(d)) {
          const sp = doneSpecs.get(d);
          session = buildSession(sp.type, sp.params, ctx, { date: d, id: sp.id || 'plan-' + d, phase, slot: sp.slot, weekIndex: k, reasons: sp.reasons });
          if (sp.movedFrom) session.movedFrom = sp.movedFrom;
          session.doneOn = sp.doneOn;
          sessionByDate.set(d, session);
        }
        const entry = dayEntry(d, session);
        if (session && session.doneOn) entry.doneRunId = doneSpecs.get(d).runId;
        if (notes.has(d)) entry.note = notes.get(d);
        dayList.push(entry);
        // M8: the work above easy that was done (from today on: planned)
        if (session && !session.doneOn && !session.softened && (d >= today || ranOn(d)) && session.work) {
          if (session.work.MP > 0) mpDone.push({ date: d, km: session.work.MP });
          if (session.work.HM > 0) hmDone.push({ date: d, km: session.work.HM });
        } else if (session && session.doneOn && session.work) {
          if (session.work.MP > 0) mpDone.push({ date: session.doneOn, km: session.work.MP });
          if (session.work.HM > 0) hmDone.push({ date: session.doneOn, km: session.work.HM });
        }
      }
      hardWeek[k] = sum(dayList.filter(e => e.session && !['race', 'test'].includes(SESSION_TYPES[e.session.type].family) && (e.date >= today || ranOn(e.date) || e.session.doneOn)).map(e => e.session.hardMinutes || 0));
      const askFrom = b && b.weekIndex === k ? b.returnDate : start;
      asked[k] = sum(dayList.filter(e => e.session && e.date >= askFrom).map(e => e.session.plannedKm)) + healthLost;
      // the target shown is what the sessions really ask for: days off and short runs after a race, illness or pain take it down
      let shownTarget = target;
      if (!isW2R && isNum(target) && (dayLimits || target < longTarget)) {
        const real = sum(dayList.filter(e => e.session && SESSION_TYPES[e.session.type].family !== 'race').map(e => e.session.plannedKm));
        if (real > target + 0.3 && target < longTarget) shownTarget = Math.min(longTarget, real >= 10 ? Math.ceil(real * 2 - 1e-9) / 2 : Math.ceil(real * 10 - 1e-9) / 10);
        else if (real < 0.92 * target) {
          shownTarget = Math.max(Math.min(1, target), real >= 10 ? Math.ceil(real * 2 - 1e-9) / 2 : Math.ceil(real * 10 - 1e-9) / 10);
          const code = weekReason[0] && weekReason[0].code === 'afterRaceWeek' ? 'afterRaceWeek' : 'weekLimited';
          weekReason.splice(0, 9, { code, params: { target: shownTarget, planned: stored } });
        }
      }
      outWeeks.push({
        start, index: k, phase, kind, targetKm: shownTarget, sizeKm: longTarget, plannedKm: isNum(w.plannedKm) ? w.plannedKm : null,
        plannedLongKm: isNum(w.plannedLongKm) ? w.plannedLongKm : null, longKm: daySpecs.longKm, tuneUp: !!daySpecs.tuneUp,
        qualityFloorKm: isNum(daySpecs.qualityFloorKm) ? daySpecs.qualityFloorKm : PARAMS.qualityCap.minWeekKm,
        doneKm: 0, reasons: weekReason.concat(weekReasons), days: dayList, ladder
      });
      if (daySpecs.autoRetest) events.push('retestScheduled');
    }
    const graduated = hasWalk && (walkPointer >= WALK_GRADUATED);

    // ---- day statuses
    const runById = new Map(allRuns.map(r => [r.id, r]));
    const counted = new Set(runs.map(r => r.id));
    function dayEntry(date, session) {
      const ids = new Set((allByDate.get(date) || []).map(r => r.id));
      if (session) for (const r of runsBySession.get(session.id) || []) ids.add(r.id);
      return { date, session, runIds: Array.from(ids), status: null };
    }
    const allDays = preDays.concat(...outWeeks.map(w => w.days));
    for (const day of allDays) {
      // a run logged for a moved session counts on the day it was run
      const own = (allByDate.get(day.date) || []).slice();
      day.runIds = own.map(r => r.id);
      // a session run on another day is done (B4); its run stays listed on the day it was run as well
      if (day.session && day.session.doneOn) {
        const r = runById.get(day.doneRunId);
        day.classification = classifyRun(r, day.session, assessment);
        day.runIds = own.map(x => x.id).concat(own.some(x => x.id === r.id) ? [] : [r.id]);
        day.status = day.classification.outcome === 'partial' || day.classification.outcome === 'stopped' ? 'partial' : 'done';
        continue;
      }
      if (!day.session) { day.status = day.date > today ? 'rest' : own.length ? 'done' : 'rest'; continue; }
      if (own.length) {
        const c = classifyRun(own.find(r => r.planSessionId === day.session.id) || own[0], day.session, assessment);
        day.status = c.outcome === 'completed' ? 'done' : c.outcome === 'stopped' ? 'partial' : c.outcome === 'unplanned' ? 'done' : c.outcome;
        day.classification = c;
      } else if (day.date === today) day.status = 'today';
      else if (day.date > today) day.status = 'planned';
      else day.status = 'missed';
    }
    for (const w of outWeeks) {
      w.doneKm = round1(sum(w.days.map(d => sum((runsByDate.get(d.date) || []).filter(r => counted.has(r.id)).map(runKm)))));
    }

    // ---- post-race block (S10) and the finished state (M11)
    let postRace = null, finish = null;
    if (raceDate) {
      const P = PARAMS.postRace;
      const easyDays = [];
      for (let i = 1; i <= P.easyDays; i++) {
        const d = addDays(raceDate, i);
        if (d <= lastDay) continue;
        if (!days.includes(weekdayOf(d)) || i === 1) continue;
        const s = buildSession('recovery', { min: P.easyMinutes }, ctx, { date: d, phase: 'postRace', slot: 'recovery', weekIndex: weeks.length, reasons: [{ code: 'postRace', params: { days: P.firstQualityDays[goalKey] || 10, n: P.firstQualityDays[goalKey] || 10 } }] });
        easyDays.push(dayEntry(d, s));
      }
      postRace = { start: addDays(raceDate, 1), end: addDays(raceDate, P.easyDays), firstQualityDate: addDays(raceDate, P.firstQualityDays[goalKey] || 10), days: easyDays };
      for (const day of easyDays) day.status = day.runIds.length ? 'done' : day.date === today ? 'today' : day.date > today ? 'planned' : 'missed';
      if (status === 'finished' && today <= postRace.end) events.push('postRace');
      if (today >= raceDate) {
        const meters = GOALS[goalKey];
        const match = matchRaceResult({ raceDate, meters, seconds: 1 }, runs, { today })
          || (runsByDate.get(raceDate) || []).filter(r => Math.abs(runKm(r) * 1000 / meters - 1) <= 0.05).map(r => ({ runId: r.id, seconds: Number(r.movingSeconds) }))[0] || null;
        if (match || today > raceDate) {
          finish = { raceDate, meters, daysSince: daysBetween(raceDate, today), result: match ? { runId: match.runId, seconds: match.seconds } : null,
            askResult: !match, postRaceUntil: postRace.end, nextPlanFrom: postRace.firstQualityDate, over: today > raceDate };
          events.push(match ? 'raceResultLogged' : 'raceResultMissing');
        }
      }
    }

    // ---- today / next
    const sessionsInOrder = allDays.filter(d => d.session && !d.session.doneOn).map(d => d.session).concat(postRace ? postRace.days.map(d => d.session) : []);
    const todaySession = sessionsInOrder.find(s => s.date === today) || null;
    let next = sessionsInOrder.find(s => s.date > today) || null;
    if (status === 'awaitingTest' && testDate && daysBetween(today, testDate) <= 7) {
      const ts = sessionsInOrder.find(s => s.date === testDate) || null;
      if (ts && ts.date > today) next = ts;
    }
    // a pain that stops the plan: nothing is offered next either, until the runner says it is gone
    const health = healthState();
    if (health && health.state === 'stop') next = null;
    let currentWeek = outWeeks.findIndex(w => today >= w.start && today <= addDays(w.start, 6));
    if (currentWeek < 0) currentWeek = today < planStart ? -1 : outWeeks.length;
    const adapt = adaptationCore({ plan, runs: allRuns, training, today });
    // missed sessions: since the plan (or its last realignment), not after the race
    const since = isDateKey(plan.realignedAt) ? plan.realignedAt : plan.createdAt;
    let missedStreak = 0, missedFrom = null;
    const pastPlanned = allDays.filter(d => d.session && d.date < today && d.date >= since);
    if (status !== 'finished') for (let i = pastPlanned.length - 1; i >= 0 && pastPlanned[i].status === 'missed'; i--) { missedStreak += 1; missedFrom = pastPlanned[i].date; }
    adapt.missedStreak = missedStreak;
    adapt.missedFrom = missedFrom;
    adapt.realign = status !== 'finished' && missedStreak >= PARAMS.missed.realignStreak;
    if (adapt.realign) events.push('realign');
    const lastBreak = breaks[breaks.length - 1] || null;
    adapt.returnDate = lastBreak ? lastBreak.returnDate : null;
    if (!screening.cleared && screening.expired) events.push('screeningExpired');
    if (Array.isArray(assessment.flags) && assessment.flags.includes('scoreOld')) events.push('scoreOld');

    // week count for the header (M13): a rolling plan has no total
    const weekNo = currentWeek < 0 ? 0 : Math.min(currentWeek + 1, outWeeks.length);
    const rollingBlock = PARAMS.fitness.blockWeeks;
    const progress = isRace ? { week: weekNo, of: outWeeks.length, rolling: false, block: null, blockWeek: null }
      : { week: currentWeek < 0 ? 0 : currentWeek + 1, of: null, rolling: true, block: currentWeek < 0 ? null : Math.floor(currentWeek / rollingBlock) + 1, blockWeek: currentWeek < 0 ? null : currentWeek % rollingBlock + 1 };

    return {
      status, weeks: outWeeks, pre: preDays.length ? { start: preStart, days: preDays } : null, postRace, finish,
      today: todaySession, next, currentWeek, progress, events: Array.from(new Set(events)),
      pacing: zones ? 'score' : 'effort',
      readiness: readinessToday, health, afterRace: afterRaceState(),
      test: test ? { kind: testKind, storedKind: test.kind, sessionId: test.sessionId, date: testDate, runId: found.run ? found.run.id : null, confirm: confirmAsk, attempt, missed: missedDay, state: testState, purpose, postponed: testPostponed, problem: found.problem } : null,
      walk: hasWalk ? { step: Math.min(walkPointerAt(today), WALK_TO_RUN_STEPS), of: WALK_TO_RUN_STEPS, stepBack: walkStepBack, graduated: walkEnd !== null && walkEnd <= today, endsBefore: walkEnd } : null,
      adaptation: adapt,
      meta: {
        asOf: today, goalKey, level, novice, allOut, intensity, cadence, raceDate, days, locale,
        qualityMax: quality0(days, level, inputs.weeklyHours, !!inputs.singles), longCaps: caps, easyPace: round1(easyPace),
        runsPerWeek: days.length, taper: isRace ? PARAMS.taper[goalKey] : [], marathonSlow,
        declaredLongest: declaredRun, tuneDates, habitShare: habit, easyMaxMinutes: easyMaxMin, healthCapKm: doctorCap ? doctorCap.km : null,
        races: efforts.filter(x => !x.planned && x.date <= today).map(x => ({ date: x.date, km: round1(x.km), runId: x.runId, noQualityUntil: addDays(x.date, x.step.noQuality) })),
        breaks: breaks.map(x => ({ lastRun: x.lastRun, returnDate: x.returnDate, days: x.days, ladder: x.ladder, factor: x.step.factor, preLevelKm: round1(x.preLevel), longKm: x.longKm })),
        continuous: hasWalk ? Array.from(contKm.entries()) : null, walkEnd, graduated
      }
    };
    /** M1, M6: what the runner has to know about their health today, the most serious first (contract §14.12), or null. */
    function healthState() {
      const make = (state, code, extra) => Object.assign({ state, code, since: null, until: null, confirm: null, answers: [] }, extra);
      const pain = painOn(today), ill = illOn(today);
      if (pain && pain.stage === 'stop') return make('stop', 'persistentPain', { since: pain.since, confirm: 'painClear' });
      if (ill && ill.ill) return make('ill', 'ill', { since: ill.first });
      if (pain && pain.stage === 'rest') return make('pain', 'painSevere', { since: pain.since, until: addDays(pain.last, PARAMS.health.restDays) });
      if (pain && pain.stage === 'red') return make('pain', 'pain', { since: pain.since, confirm: 'painClear' });
      if (doctor) return make('doctor', 'doctor', { since: safety.screening && safety.screening.at || null, confirm: doctor.answers.every(x => x === 'recentIllness') ? 'screening' : 'doctor', answers: doctor.answers });
      if (ill && today <= ill.until) return make('illReturn', 'illReturn', { since: ill.first, until: ill.until });
      if (pain) return make('painReturn', 'painReturn', { since: pain.since });
      return null;
    }
    /** M2: the reverse taper that still holds today, or null. */
    function afterRaceState() {
      const x = efforts.filter(e => !e.planned && e.date < today && today <= addDays(e.date, Math.max(e.step.noQuality, 7 * e.step.weekly.length)) && e.km >= 8).sort((a, b) => b.km - a.km)[0];
      return x ? { date: x.date, km: round1(x.km), runId: x.runId, noQualityUntil: addDays(x.date, x.step.noQuality), until: addDays(x.date, Math.max(x.step.noQuality, 7 * x.step.weekly.length)) } : null;
    }
    /** Completed walk-to-run steps as of `today` (the projection runs ahead of it). */
    function walkPointerAt(date) {
      let best = 0;
      for (const day of allDays) {
        if (!day.session || day.session.type !== 'runWalk') continue;
        const st = day.session.params.week * 3 + day.session.params.run;
        if (day.date < date || (day.date === date && day.runIds.length)) best = day.runIds.length && runById.get(day.runIds[0]) && passesWalkStep(runById.get(day.runIds[0]), st) ? st + 1 : st;
        else return st;
      }
      return best;
    }
  }

  /** Race-day data on a race or tune-up session (M10): target, pacing and the race-day strategy of raceDay(); no times after a "yes". */
  function raceInfo(meters, assessment, training, level, locale, zones, saidYes) {
    const predictions = isObject(assessment.predictions) ? assessment.predictions : {};
    // after a "yes" in the health questions no finish time and no race pace is suggested: the race is run by feel
    const pr = level === 'beginner' || saidYes ? null : isObject(assessment.goal) && assessment.goal.meters === meters ? assessment.goal : predictions[meters] || null;
    const day = raceDay({ goal: { type: 'race', meters }, prediction: pr, zones, firstMarathon: isObject(training.safety) && !!training.safety.firstMarathonAdvice, locale });
    return { meters, targetSeconds: day.seconds, targetPace: day.pace, text: day.targetText || t('race.effort', null, locale), strategy: day };
  }

  /** Why a session may not be moved from `from` to `to` (a reason code), or null. */
  function moveProblem(o) {
    const { spec, from, to, raceDate, testDate, tuneDates } = o;
    if (spec.type === 'race' || spec.type === 'tuneUp') return 'race';
    if (to < o.weekStart || mondayOf(to) < mondayOf(from)) return 'earlierWeek';
    if (daysBetween(addDays(mondayOf(from), 6), to) > 2) return 'otherWeek';        // nothing is made up in a later week
    if (to > o.lastDay || (raceDate && to > raceDate)) return 'afterPlan';
    if (raceDate && to === raceDate) return 'race';
    if (tuneDates.includes(to)) return 'tuneUp';
    if (testDate && to === testDate && spec.family !== 'test') return 'test';
    if (mondayOf(to) === mondayOf(from) && o.isFixed(to)) return 'test';
    const key = SESSION_TYPES[spec.type].key;
    if (raceDate && daysBetween(to, raceDate) === 1 && SESSION_TYPES[spec.type].family === 'long') return 'beforeRace';
    if (key && raceDate && daysBetween(to, raceDate) < PARAMS.raceSharpen.minDaysBefore) return 'beforeRace';
    if (key && tuneDates.some(x => Math.abs(daysBetween(to, x)) < PARAMS.spacing.keyMinDays)) return 'tuneUp';
    if (key && testDate && Math.abs(daysBetween(to, testDate)) < PARAMS.spacing.keyMinDays && spec.family !== 'test') return 'test';
    return null;
  }

  /**
   * moveTargets({ materialized, date, plan? }) -> { date, session, allowed, discouraged, blocked, best }
   * Where the session of `date` can be moved (ui review M9). Every entry: { date, reasons: [codes] }.
   *   allowed      no objection; `best` is the first of them (the nearest later day, else the nearest one), or null;
   *   discouraged  possible, with the reasons: keySpacing (< 48 h from a hard session: it would become an easy run),
   *                hasSession (that day's session is dropped), longSpacing (next to the long run), otherWeek (adds to
   *                the next week), afterBreak / afterRace / recentPain / beforeRace (no fast session there);
   *   blocked      past, ran, race, tuneUp, test, beforeRace, earlierWeek, otherWeek (over 2 days into the next week), afterPlan.
   */
  function moveTargets(input) {
    const inp = isObject(input) ? input : {};
    const m = isObject(inp.materialized) ? inp.materialized : null;
    const empty = { date: inp.date || null, session: null, allowed: [], discouraged: [], blocked: [], best: null };
    if (!m || !isDateKey(inp.date) || !Array.isArray(m.weeks)) return empty;
    const list = (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
    const byDate = new Map(list.map(d => [d.date, d]));
    const day = byDate.get(inp.date);
    const session = day && day.session;
    if (!session) return empty;
    const meta = m.meta || {}, today = meta.asOf;
    const out = Object.assign({}, empty, { session });
    if (session.type === 'race' || session.type === 'tuneUp') return out;
    const spec = { type: session.type, family: SESSION_TYPES[session.type].family };
    const weekStart = mondayOf(inp.date);
    const lastDay = list.length ? list[list.length - 1].date : inp.date;
    const testDate = m.test && m.test.date && m.test.state === 'pending' ? m.test.date : null;
    const tuneDates = list.filter(d => d.session && d.session.type === 'tuneUp').map(d => d.date);
    const isFixed = d => { const x = byDate.get(d); return !!(x && x.session && ['race', 'test'].includes(SESSION_TYPES[x.session.type].family)); };
    const keys = list.filter(d => d.session && d.session.key && d.date !== inp.date).map(d => d.date);
    const longs = list.filter(d => d.session && SESSION_TYPES[d.session.type].family === 'long' && d.date !== inp.date).map(d => d.date);
    for (let i = -6; i <= 9; i++) {
      const d = addDays(inp.date, i);
      if (i === 0 || d < weekStart || d > addDays(weekStart, 9)) continue;
      const target = byDate.get(d);
      if (!target) continue;
      let blocked = d < today ? 'past' : target.runIds && target.runIds.length ? 'ran' : moveProblem({ spec, from: inp.date, to: d, weekStart, raceDate: meta.raceDate, testDate, tuneDates, lastDay, isFixed });
      if (blocked) { out.blocked.push({ date: d, reasons: [blocked] }); continue; }
      const reasons = [];
      if (session.key && keys.some(x => Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays)) reasons.push('keySpacing');
      if (session.key && (meta.breaks || []).some(b => d >= mondayOf(b.returnDate) && d < addDays(b.returnDate, (PARAMS.breakLadder.steps.find(x => b.days <= x.maxDays) || {}).noQualityDays || 0))) reasons.push('afterBreak');
      if (target.session) reasons.push('hasSession');
      if (SESSION_TYPES[session.type].family === 'long' ? keys.some(x => Math.abs(daysBetween(x, d)) === 1) : session.key && longs.some(x => Math.abs(daysBetween(x, d)) === 1)) reasons.push('longSpacing');
      if (d > addDays(weekStart, 6)) reasons.push('otherWeek');
      (reasons.length ? out.discouraged : out.allowed).push({ date: d, reasons });
    }
    const later = out.allowed.find(x => x.date > inp.date);
    const earlier = out.allowed.filter(x => x.date < inp.date).slice(-1)[0];
    out.best = later ? later.date : earlier ? earlier.date : null;
    return out;
  }

  /**
   * The longest run of the last month the runner declared in plan setup (plan.inputs.longestKm), when it is
   * longer than anything logged in the 30 days before the plan was made: it counts as a run on the day
   * before the plan (so for 30 days) in the 1.10 x longest-run cap. null otherwise.
   */
  function declaredLongestOf(plan, runs) {
    const km = isObject(plan.inputs) ? plan.inputs.longestKm : null;
    if (!isNum(km) || !isDateKey(plan.createdAt) || plan.inputs.longestSource === 'log') return null;      // (what was logged is in the log)
    const from = addDays(plan.createdAt, -PARAMS.longRun.recentDays);
    const logged = Math.max(0, ...runs.filter(r => runDate(r) >= from && runDate(r) < plan.createdAt).map(runKm));
    return km > logged + 0.05 ? { date: addDays(plan.createdAt, -1), km } : null;
  }

  /** Taper factor of week k; a race on Monday-Wednesday repeats the last factor for the week before the race week (M5). */
  function taperFactorFor(goalKey, weeks, k, raceDate) {
    const base = PARAMS.taper[goalKey] || [1];
    const list = raceDate && weekdayOf(raceDate) <= 2 ? base.concat(base.slice(-1)) : base;
    const taperIdx = [];
    weeks.forEach((w, i) => { if (w.kind === 'taper' || w.kind === 'race') taperIdx.push(i); });
    const pos = taperIdx.indexOf(k);
    const f = pos < 0 ? null : list[list.length - taperIdx.length + pos];
    return isNum(f) ? f : list[list.length - 1];
  }
  function lastBuildTarget(k, weeks, targets, tuned, raceLight) {
    for (let j = k - 1; j >= 0; j--) if (weeks[j].kind === 'build' && !tuned[j] && !(raceLight && raceLight[j]) && isNum(targets[j])) return targets[j];
    return null;
  }

  function toEasySpec(spec, ctx, code) {
    const minutes = clamp(Math.round((spec.minutes || 40)), 20, 60);
    let km = Math.max(PARAMS.sessions.easyMinKm, round05(minutes * 60 / ctx.easyPace));
    if (isNum(spec.maxKm) && spec.maxKm > 0) km = Math.max(1, Math.min(km, niceFloor(spec.maxKm)));
    if (isNum(spec.params && spec.params.km) && SESSION_TYPES[spec.type].family === 'long') km = Math.min(km, spec.params.km);
    else if (spec.type) km = Math.max(1, Math.min(km, niceFloor(measure(spec.type, spec.params || {}, ctx).km + (measure(spec.type, spec.params || {}, ctx).raceKm || 0))));   // never longer than what it replaces
    return { type: 'easy', params: { km }, slot: spec.slot, id: spec.id, movedFrom: spec.movedFrom, family: 'easy', reasons: (spec.reasons || []).concat([{ code, params: {} }]), minutes };
  }

  /**
   * One week's sessions as specs { type, params, slot, reasons } by date, sized to the target with the
   * hard caps (long-run, quality, easy share, two-longest spacing).
   */
  function planWeekSessions(o) {
    const byDate = new Map();
    const weekReasons = [];
    const out = { byDate, weekReasons, longKm: null, retestPlaced: null, tuneUp: null, autoRetest: null };
    const { w, k, phase, kind, target, start, goalKey, level, days, ctx } = o;
    const dateOf = wd => addDays(start, wd);
    const spec = (type, params, slot, reasons) => ({ type, params, slot, reasons: reasons || [], family: SESSION_TYPES[type].family });

    // quality count
    let q = quality0(days, level, o.inputs.weeklyHours, !!o.inputs.singles);
    if (phase === 'bridge') q = Math.min(q, 1);
    if (o.intensity === 'easy') q = 0;
    const isRaceWeek = kind === 'race';
    const tuneLimits = PARAMS.tuneUp[goalKey] || null;
    const layout = weekLayout(days, { quality: q });
    const slots = {};
    layout.forEach(x => { if (x.slot !== 'rest') slots[x.weekday] = x.slot; });
    const longWd = layout.find(x => x.slot === 'long') ? layout.find(x => x.slot === 'long').weekday : null;
    const longDate = longWd !== null ? dateOf(longWd) : null;

    const tuneMeters = o.tuneMeters, tuneUp = tuneMeters !== null;
    if (o.tuneWhy && goalKey !== 'fitness') weekReasons.push({ code: o.tuneWhy, params: {} });

    // phase progression index (non-recovery weeks since the phase started)
    let p = 0;
    for (let j = k - 1; j >= 0 && o.weeks[j].phase === w.phase; j--) if (o.weeks[j].kind === 'build') p += 1;
    // coaching review: the fast main set grows over the build and specific phases together (the specific phase does not
    // start it again): pq counts their earlier build weeks, and with paces from a score (no break, no beginner) the quality
    // caps of a small week grow with it (qualityCap.progress)
    const fastPhase = phase === 'build' || phase === 'specific';
    let pq = p;
    if (fastPhase) { pq = 0; for (let j = 0; j < k; j++) if (o.weeks[j].kind === 'build' && (o.weeks[j].phase === 'build' || o.weeks[j].phase === 'specific')) pq += 1; }
    const grows = fastPhase && kind === 'build' && !!ctx.zones && level !== 'beginner' && o.ladder === 'continue' && !o.rebreak;
    out.qualityFloorKm = grows ? qualityFloorKm(pq) : PARAMS.qualityCap.minWeekKm;
    const menuPhase = phase === 'bridge' ? 'base' : phase === 'race' ? 'taper' : phase;
    const menu = (MENU[goalKey] || MENU.fitness)[menuPhase] || MENU.fitness.base;
    const caps = capsFor(target, out.qualityFloorKm);
    const limits = isObject(o.limits) ? o.limits : { MP: Infinity, HM: Infinity, minutes: Infinity };
    caps.MP = Math.min(caps.MP, limits.MP);
    caps.HM = Math.min(caps.HM, limits.HM);
    /** M8 / minors: a fast session with under `minWorkMinutes` of work is not worth its warm-up (short reps: 3.5 minutes). */
    const worthIt = (type, params) => measure(type, params, ctx).hard >= (type === 'reps' ? 3.5 : PARAMS.sessions.minWorkMinutes);

    // special days: race, tune-up, test, retest
    const special = new Map();
    if (o.raceDate && o.raceDate >= start && o.raceDate <= addDays(start, 6)) {
      special.set(o.raceDate, spec('race', { meters: GOALS[goalKey] }, 'race', o.allOut ? [] : [{ code: 'screeningNotCleared', params: {} }]));
    }
    if (tuneUp) {
      special.set(longDate, spec('tuneUp', { meters: tuneMeters }, 'race', [{ code: tuneMeters < tuneLimits.meters ? 'tuneUpShorter' : 'tuneUp', params: {} }]));
      out.tuneUp = { date: longDate, meters: tuneMeters };
    }
    if (o.testDate && o.testDate >= start && o.testDate <= addDays(start, 6) && !special.has(o.testDate)) {
      // (a week too small for the all-out session - after illness, a break or a race - holds a talk test instead)
      const params = o.testParams(o.testDate);
      const tooBig = o.testKind === 'timeTrial' && o.testDate >= o.today && isNum(target) && (!params || measure('timeTrial', params, ctx).km > 0.75 * target);
      const s = tooBig ? spec('talkTest', {}, 'test', o.testReasons().concat([{ code: 'testTooLong', params: {} }])) : spec(o.testKind, params, 'test', o.testReasons());
      if (tooBig) out.testSwapped = true;
      s.id = o.test.sessionId;
      special.set(o.testDate, s);
    }
    const qDays = Object.keys(slots).map(Number).filter(wd => /^q/.test(slots[wd])).sort((a, b) => a - b);
    const retestKind = o.allOut ? 'timeTrial' : 'talkTest';
    // a re-test waits for a week that can hold it (with the long run): never a jump for a runner who ran little
    const retestParams = d => (retestKind === 'talkTest' ? {} : timeTrialParams(o.longestBefore(d, PARAMS.longRun.recentDays), isNum(target) ? target : null, ctx));
    const holds = d => retestParams(d) !== null;
    for (let i = 0; i < 7; i++) {
      const d = dateOf(i);
      if (!o.autoRetests.has(d) || special.has(d) || (o.testDate && o.testDate >= o.today) || (d < o.today && kind !== 'build' && kind !== 'recovery') || !holds(d)) continue;
      special.set(d, spec(retestKind, retestParams(d), 'test', [{ code: 'retest', params: {} }]));
      if (d >= o.today) out.autoRetest = d;
    }
    if (o.retestNext && goalKey === 'fitness' && o.status !== 'awaitingTest' && kind === 'build' && !special.size) {
      // (0.9.1: never within allOutGapDays of the plan's own coming test, a re-test the runner chose included)
      const cand = qDays.map(dateOf).find(d => d >= o.retestNext && !special.has(d) && !o.testBlocked(d, PARAMS.test.retestGapDays) && !o.shownTestNear(d)
        && !(o.testDate && o.testDate >= o.today && o.test && o.test.kind === 'timeTrial' && Math.abs(daysBetween(d, o.testDate)) < PARAMS.test.allOutGapDays)
        && !(o.keyDates || []).some(x => x < d && daysBetween(x, d) <= PARAMS.test.gapAfterHardDays));      // D10: two easy days before it
      if (cand && isNum(target) && holds(cand)) { special.set(cand, spec(retestKind, retestParams(cand), 'test', [{ code: 'retestDue', params: {} }])); out.retestPlaced = cand; }
    }
    // a race / test removes quality within 2 days before it, and the day before a race is short
    const raceLike = Array.from(special.entries()).filter(([, s]) => s.family === 'race' || s.family === 'test').map(([d]) => d);

    // quality specs
    const quality = [];
    const blockedWhy = new Map();
    qDays.forEach((wd, i) => {
      const d = dateOf(wd);
      if (special.has(d)) return;
      const block = o.qualityBlock(d);
      if (block) { blockedWhy.set(d, block); return; }
      const left = o.raceDate ? daysBetween(d, o.raceDate) : Infinity;
      if (left >= 0 && left <= 6 && quality.some(x => daysBetween(x.d, o.raceDate) <= 6)) { blockedWhy.set(d, 'beforeRace'); return; }   // one sharpening session in the last 7 days
      if (quality.length >= o.maxQuality) { blockedWhy.set(d, o.maxQualityWhy || 'afterBreak'); return; }
      if (raceLike.some(x => Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays)) return;
      if (raceLike.some(x => special.get(x).type === 'timeTrial' && x > d && daysBetween(d, x) <= PARAMS.test.gapAfterHardDays)) { blockedWhy.set(d, 'beforeTest'); return; }
      if (isRaceWeek || tuneUp) {
        // race week: one sharpening session >= 3 days before the race; tune-up week: q1 only
        if (i > 0) return;
        if (isRaceWeek) {
          const before = o.raceDate ? daysBetween(d, o.raceDate) : 0;
          if (before < PARAMS.raceSharpen.minDaysBefore || !SHARPEN[goalKey] || !typeAllowed(SHARPEN[goalKey].type, o.intensity)) return;
          const sh = SHARPEN[goalKey];
          let params = Object.assign({}, sh.params);
          const fits = pp => {
            const work = BUILDERS[sh.type](pp, ctx).work || {};
            return Object.keys(work).every(c => work[c] <= caps[c] + 1e-9);
          };
          while (params && !fits(params)) {
            if (params.m && params.m > 400) params = Object.assign({}, params, { m: params.m - 200 });
            else if (params.km && params.km > 1) params = Object.assign({}, params, { km: params.km - 1 });
            else params = params.reps > 2 ? Object.assign({}, params, { reps: params.reps - 1 }) : null;
          }
          if (params) quality.push({ d, s: spec(sh.type, params, 'q1') });
          return;
        }
      }
      // (a week with one fast day rotates its own menu: a 5 km plan on three days alternates VO2max and threshold work)
      const single = qDays.length === 1 && MENU_SINGLE[goalKey] && MENU_SINGLE[goalKey][menuPhase];
      let options = o.inputs.singles && o.inputs.weeklyHours === '5to8' && menuPhase !== 'taper' ? ['subThreshold'] : single || menu[Math.min(i, menu.length - 1)];
      options = options.filter(x => typeAllowed(x, o.intensity));
      if (!options.length) options = PARAMS.screening.moderateTypes.slice(0, 2);       // health answers: threshold work instead (M6)
      let type = options[p % options.length];
      // (the plan-wide index pq sizes the VO2max / threshold sets only: race-pace work - half / marathon / 10 km pace - and
      // the other types keep the phase-local p, so they ramp up again from their first step in the specific phase)
      const progOf = x => (PQ_TYPES.includes(x) ? pq : p);
      let params = sizeQuality(type, progOf(type), caps, ctx, target);
      if (params && !worthIt(type, params)) params = null;
      if (!params) {
        for (const alt of ['tempo', 'fartlek', 'intervals', 'hills']) {
          if (!typeAllowed(alt, o.intensity)) continue;
          params = sizeQuality(alt, progOf(alt), caps, ctx, target);
          if (params && worthIt(alt, params)) { type = alt; break; }
          params = null;
        }
      }
      // M8: never a weekday session longer than qualityMaxKm
      for (let i = 0; params && i < 8 && measure(type, params, ctx).km > PARAMS.sessions.qualityMaxKm; i++) params = shrinkQuality(type, params);
      if (params) quality.push({ d, s: spec(type, params, slots[wd]) });
    });

    // long run
    let longKm = null;
    // smallest runs: 2 km, less in a tiny week (a 3 km week is three 1 km runs, not one 2 km run)
    // a running week has no 2 km filler runs: fewer runs of at least 3 km / 18 minutes instead
    const P_S = PARAMS.sessions;
    const easyMin = !isNum(target) ? 2 : level !== 'beginner' && target >= P_S.easyMinWeekKm ? round1(Math.max(P_S.easyMinKm, P_S.easyMinMinutes * 60 / ctx.easyPace)) : level !== 'beginner' ? clamp(round1(target / (target < 5 ? 2.2 : 4)), 1, 3) : clamp(round1(target / (days.length + 1)), 1, 2);
    const longMin = isNum(target) ? clamp(round1(0.4 * target), 1, PARAMS.longRun.minKm) : PARAMS.longRun.minKm;
    const daysToRace = d => (o.raceDate ? daysBetween(d, o.raceDate) : Infinity);
    const longTarget = isNum(o.longTarget) ? o.longTarget : target;
    const shareNow = isNum(target) ? shareCapKm(days.length, longTarget, goalKey, o.weeks.length - 1 - k, phase, o.habit) : Infinity;
    // a time trial next to the long-run day takes the week's place of the long run (two longest runs >= 60 h apart)
    const testDay = Array.from(special.keys()).find(d => special.get(d).type === 'timeTrial');
    const testNearLong = !!testDay && longDate && Math.abs(daysBetween(testDay, longDate)) < 3;
    const longOk = longDate && !special.has(longDate) && !isRaceWeek && !testNearLong
      && !(daysToRace(longDate) >= 0 && daysToRace(longDate) <= PARAMS.longRun.noLongBeforeRaceDays);          // M5
    const recentLong = longDate ? o.longestBefore(longDate, PARAMS.longRun.recentDays) : 0;
    if (longOk) {
      const stored = isNum(w.plannedLongKm) ? w.plannedLongKm : null;
      let L = stored !== null ? stored : isNum(target) ? Math.max(target * 0.3, recentLong) : PARAMS.longRun.minKm;      // (a tune-up week without its race: the long run stays)
      const b = o.rebreak;
      // 0.1 km steps: rounding a short long run down to 0.5 km would freeze it (4.5 x 1.1 = 4.95 -> 4.5)
      const noHistory = b ? Math.max(1, b.longKm) : PARAMS.longRun.noHistoryKm;
      let recentCap = Math.floor((recentLong > 0 ? PARAMS.longRun.recentFactor * recentLong : noHistory) * 10 + 1e-9) / 10;
      // C1: after a break the long run starts from longFactor x the longest one before it, and grows from what was run since
      if (b && recentLong > 0) {
        const since = o.longestIn(b.returnDate, longDate);
        recentCap = Math.min(recentCap, Math.floor(Math.max(b.longKm, PARAMS.longRun.recentFactor * since) * 10 + 1e-9) / 10);
      }
      const reasonsL = [];
      if (L > recentCap) { L = recentCap; reasonsL.push({ code: b ? 'afterBreakLong' : 'longCap', params: { km: recentCap } }); }
      if (L > o.caps.km) { L = o.caps.km; reasonsL.splice(0, 9, { code: 'longAbsCap', params: { km: o.caps.km } }); }
      const share = shareNow;
      if (isNum(target) && L > share + 1e-9) { L = niceFloor(share); reasonsL.splice(0, 9, { code: 'longShare', params: { km: L, share: Math.round(share / target * 100) } }); }
      if (isNum(target) && days.length === 1) L = niceFloor(Math.min(L, target));
      // the long run leaves room for the week's other runs (minimum size each)
      if (isNum(target) && days.length > 1) {
        const others = Math.min(Object.keys(slots).length - 1, Math.max(1, Math.round(0.65 * target / easyMin)));
        // optional runs are dropped before the long run shrinks below ~35 % of a small week
        const room = Math.max((longTarget < PARAMS.sessions.easyMinWeekKm ? 0.45 : 0.35) * longTarget, target - others * easyMin);
        if (L > room) L = Math.max(Math.min(longMin, recentCap), niceFloor(room));
      }
      // coaching review: with one easy day beside the fast one (three running days) the long run does not take all of
      // the growth - it grows past the longest run of 30 days only while the easy run keeps easyMidMinutes (5 km and
      // fitness plans, where the long run is no race-specific need)
      if (isNum(target) && kind === 'build' && level !== 'beginner' && (goalKey === '5k' || goalKey === 'fitness') && Object.keys(slots).length === 3 && quality.length === 1) {
        const qKm = sum(quality.map(x => measure(x.s.type, x.s.params, ctx).km));
        const mid = Math.max(easyMin, PARAMS.longRun.easyMidMinutes * 60 / ctx.easyPace);
        const grow = niceFloor(target - qKm - mid);
        // (review: only beside a really logged long run - a declared or planned one froze the long run of a plan without
        // runs; never below the easy run it makes room for, nor so short that the fast session no longer fits 0.5 km under
        // it - in a week under qualityCap.minWeekKm counted with the compact warm-up it takes there first)
        const loggedLong = o.loggedLongBefore(longDate, PARAMS.longRun.recentDays);
        const fitKm = sum(quality.map(x => measure(x.s.type, target < PARAMS.qualityCap.minWeekKm && COMPACT_TYPES.includes(x.s.type) ? Object.assign({}, x.s.params, { compact: true }) : x.s.params, ctx).km)) + 0.5;
        const keep = fitKm >= 8 ? Math.ceil(fitKm * 2 - 1e-9) / 2 : Math.ceil(fitKm * 10 - 1e-9) / 10;
        if (L > grow && loggedLong >= longMin) L = Math.min(L, Math.max(Math.min(L, loggedLong), grow, keep, mid));
      }
      L = Math.max(Math.min(longMin, recentCap), niceFloor(L));
      longKm = L;
      let type = 'long', params = { km: L };
      if (o.caps.timeBased && goalKey === 'marathon') {
        params = { min: Math.max(Math.min(20, Math.floor(recentCap * ctx.easyPace / 60)), Math.floor(L * ctx.easyPace / 60)) };
        reasonsL.push({ code: 'timeBased', params: {} });
      }
      if (kind === 'build' && o.ladder === 'continue' && !b && level !== 'beginner' && p % 2 === 1 && phase === 'specific' && !o.qualityBlock(longDate)) {
        if (goalKey === 'half' && typeAllowed('longFastFinish', o.intensity)) {
          const finishKm = Math.min(5, 3 + Math.floor(p / 2), Math.floor(caps.HM));
          if (finishKm >= 2 && L >= finishKm + 4) { type = 'longFastFinish'; params = { km: L, finishKm }; }
        } else if (goalKey === 'marathon' && !o.caps.timeBased && typeAllowed('longMp', o.intensity)) {
          const options = [[2, 3], [2, 4], [3, 4], [3, 5], [4, 5]];      // (within the growth limit, M8)
          let pick = null;
          for (let i = Math.min(Math.floor(p / 2), options.length - 1); i >= 0; i--) {
            const [reps, segKm] = options[i];
            if (reps * segKm <= caps.MP + 1e-9 && L >= reps * (segKm + 1) + 3) { pick = { reps, segKm }; break; }
          }
          if (pick) { type = 'longMp'; params = { km: L, reps: pick.reps, segKm: pick.segKm }; }
        }
      }
      byDate.set(longDate, spec(type, params, 'long', reasonsL));
      // a key long run must keep 48 h from quality: drop quality days too close to it
      if (SESSION_TYPES[type].key) {
        for (let i = quality.length - 1; i >= 0; i--) if (Math.abs(daysBetween(quality[i].d, longDate)) < PARAMS.spacing.keyMinDays) quality.splice(i, 1);
      }
    }
    out.longKm = longKm;
    for (const [d, s] of special) byDate.set(d, s);
    quality.forEach(({ d, s }) => byDate.set(d, s));

    // easy / recovery / extra sessions
    const flexible = [];
    Object.keys(slots).map(Number).sort((a, b) => a - b).forEach(wd => {
      const d = dateOf(wd);
      if (byDate.has(d)) return;
      if (o.raceDate && d > o.raceDate) return;            // after the race: rest
      const dayBeforeRace = raceLike.some(x => daysBetween(d, x) === 1 && special.get(x).family === 'race') || daysToRace(d) === 1;
      const slot = slots[wd] === 'recovery' || dayBeforeRace ? 'recovery' : 'easy';
      flexible.push({ d, wd, slot, dayBeforeRace, nearRace: (daysToRace(d) >= 0 && daysToRace(d) <= 3) || raceLike.some(x => x > d && daysBetween(d, x) <= 3 && special.get(x).family === 'race'), reason: blockedWhy.get(d) || null });
    });
    // gt8 medium-long run (>= 60 h before the long run)
    if (o.inputs.weeklyHours === 'gt8' && ['half', 'marathon'].includes(goalKey) && ['build', 'specific'].includes(phase) && kind === 'build'
      && isNum(target) && target >= PARAMS.hoursFamily.gt8.mediumLongMinWeekKm && longDate) {
      const far = flexible.filter(f => f.slot === 'easy' && daysBetween(f.d, longDate) >= 3).sort((a, b) => a.d.localeCompare(b.d))[0];
      // never longer than 1.10 x the longest recent run, and shorter than the week's long run
      const maxKm = far && !o.rebreak && longKm !== null ? Math.min(PARAMS.longRun.recentFactor * o.longestBefore(far.d, PARAMS.longRun.recentDays), longKm - 0.5) : 0;
      const min = Math.min(PARAMS.sessions.mediumLongMinutes, floor5(maxKm * ctx.easyPace / 60));
      if (far && min >= PARAMS.sessions.easyMaxMinutes) { byDate.set(far.d, spec('mediumLong', { min }, 'easy')); flexible.splice(flexible.indexOf(far), 1); }
    }

    // ---- sizing: fixed sessions (long, quality, races, tests) first, then a water-fill of the
    // flexible easy / recovery days within their caps:
    //   every training run < the long run (the long run is the longest of the week);
    //   a run < 3 days from the long run stays below the biggest run >= 3 days away (two longest >= 60 h);
    //   easy <= 70 min, recovery 20-40 min, the day before a race 20 min.
    const ep = ctx.easyPace;
    const S = PARAMS.sessions;
    const sizeOf = new Map();
    const measureAt = d => { const sp = byDate.get(d); sizeOf.set(d, measure(sp.type, sp.params, ctx)); return sizeOf.get(d); };
    Array.from(byDate.keys()).forEach(measureAt);
    const hasLong = () => !!(longDate && byDate.has(longDate) && byDate.get(longDate).family === 'long');
    // a week without a long run (race, tune-up, test): no run longer than the recent longest one, in race week 50 min
    const sinceBreak = o.rebreak && longDate ? Math.max(1, o.rebreak.longKm, o.longestIn(o.rebreak.returnDate, longDate)) : Infinity;
    const noLongMax = Math.max(1, Math.min(sinceBreak, recentLong > 0 ? recentLong : PARAMS.longRun.noHistoryKm, isRaceWeek || (o.raceDate && daysToRace(start) <= 8) ? 50 * 60 / ep : Infinity, testNearLong ? measure('timeTrial', {}, ctx).km : Infinity) + 0.5);
    const longSize = () => (hasLong() ? sizeOf.get(longDate).km : noLongMax);
    // two longest runs >= 60 h apart: only when a running day lies that far from the long run (M10); on adjacent days
    // the long run's share of the week is capped instead (longShare.byRuns)
    const canSpread = longDate !== null && Object.keys(slots).some(wd => Math.abs(Number(wd) - longWd) >= 3);
    const nearLong = d => hasLong() && canSpread && d !== longDate && Math.abs(daysBetween(d, longDate)) < 3;
    // a recovery run may drop to 10 min so it never outgrows a short long run
    const minKmOf = f => (f.slot === 'recovery'
      ? Math.min((f.dayBeforeRace ? 15 : S.recoveryMinutes[0]) * 60 / ep, Math.max(10 * 60 / ep, Math.min(longSize() - 0.5, isNum(target) ? (target < S.easyMinWeekKm ? 0.28 : 0.4) * target : Infinity)))
      : Math.max(1, Math.min(easyMin, longSize() - 0.1)) + f.extraKm);
    const baseMaxOf = f => (f.dayBeforeRace ? 20 * 60 / ep : f.nearRace ? 40 * 60 / ep : f.slot === 'recovery' ? S.recoveryMinutes[1] * 60 / ep : (o.easyMaxMin || S.easyMaxMinutes) * 60 / ep + f.extraKm);
    // strides on one easy day, hill sprints instead of strides every other base week (runners)
    // (coaching review: strides are no key session; they may stand two days before the long run, never on the day before
    // it - so three-day weeks such as Tue / Thu / Sat get them too; hill sprints keep away from the long run)
    let extraPlaced = false;
    const dayBeforeLong = d => hasLong() && daysBetween(d, longDate) === 1;
    flexible.forEach(f => {
      f.extra = null; f.extraKm = 0; f.alloc = 0;
      if (extraPlaced || f.slot !== 'easy' || level === 'beginner' || isRaceWeek || phase === 'bridge' || dayBeforeLong(f.d) || o.intensity !== 'full' || o.rebreak || o.qualityBlock(f.d)) return;
      const hills = phase === 'base' && k % 2 === 1;
      if (nearLong(f.d) && hills) return;
      if (hills) { f.extra = 'hillSprints'; f.n = S.hillSprints.reps[p >= 2 ? 1 : 0]; f.extraKm = f.n * (S.hillSprints.seconds + S.hillSprints.walkSeconds) / ep; }
      else { f.extra = 'strides'; f.n = S.strides.reps[p >= 2 ? 1 : 0]; f.extraKm = f.n * (S.strides.seconds + S.strides.jogSeconds) / ep; }
      extraPlaced = true;
    });
    /** Shortens the week's long run to km (a timed one to the same minutes); false when it cannot get shorter. */
    const setLong = km => {
      const ls = byDate.get(longDate);
      if (isNum(ls.params.min)) {
        const min = Math.max(8, Math.floor(km * ep / 60));
        if (min >= ls.params.min) return false;
        byDate.set(longDate, spec('long', { min }, 'long', ls.reasons));
      } else byDate.set(longDate, spec('long', { km }, 'long', ls.reasons));
      measureAt(longDate);
      longKm = km; out.longKm = km;
      return true;
    };
    const qualityDates = () => Array.from(byDate.keys()).filter(d => byDate.get(d).family === 'quality');
    const toFlexible = (d, code) => {
      byDate.delete(d); sizeOf.delete(d);
      const qi = quality.findIndex(x => x.d === d); if (qi >= 0) quality.splice(qi, 1);
      flexible.push({ d, wd: weekdayOf(d), slot: 'easy', dayBeforeRace: false, extra: null, extraKm: 0, alloc: 0, reason: code });
    };
    /** Fast sessions shrunk to a token amount of work become easy runs (race week keeps its sharpening). */
    const dropTokens = () => {
      if (isRaceWeek) return;
      for (const d of qualityDates()) if (!worthIt(byDate.get(d).type, byDate.get(d).params)) toFlexible(d, 'qualityReduced');
    };
    if (isNum(target)) {
      // the main sets as sized: a set cut below them this week gets its reps back before any longer warm-up (coaching review)
      const sized = new Map(qualityDates().map(d => [d, Object.assign({}, byDate.get(d).params)]));
      // a small week (under qualityCap.minWeekKm) takes the compact warm-up before any cut of its main set; a bigger one keeps
      // the full warm-up (and its easy minutes) until the cut would leave a token
      const compactFirst = target < PARAMS.qualityCap.minWeekKm;
      // quality sessions stay shorter than the long run
      for (const d of qualityDates()) {
        let loop = 0;
        while (sizeOf.get(d).km > longSize() - 0.5 && loop++ < 12) {
          const sp = byDate.get(d);
          // 0.9.1: a shorter warm-up and cool-down rather than a token or no fast session at all: a 15-25 km week keeps its
          // VO2max or threshold session (the main set stays whole). Coaching review: in a small week the compact warm-up comes
          // before any cut of the main set, not only before a cut to a token
          let smaller = shrinkQuality(sp.type, sp.params);
          const canCompact = !sp.params.compact && COMPACT_TYPES.includes(sp.type) && !(isNum(sp.params.ext) && sp.params.ext > 0);
          if (canCompact && (compactFirst || !smaller || !worthIt(sp.type, smaller))) smaller = Object.assign({}, sp.params, { compact: true });
          if (!smaller) { toFlexible(d, isRaceWeek ? null : 'qualityReduced'); break; }
          sp.params = smaller; measureAt(d);
        }
      }
      dropTokens();
      // M8: the week's hard minutes grow in steps (before the easy runs are sized, so the volume stays)
      const hardOk = () => sum(Array.from(byDate.keys()).filter(d => byDate.get(d).family !== 'race').map(d => sizeOf.get(d).hard)) <= limits.minutes + 0.5;
      for (let i = 0; i < 30 && !hardOk(); i++) {
        const d = qualityDates().sort((x, y) => sizeOf.get(y).hard - sizeOf.get(x).hard)[0];
        if (!d) break;
        const sp = byDate.get(d);
        const smaller = shrinkQuality(sp.type, Object.assign({}, sp.params, { ext: 0, extCd: 0 }));
        if (!smaller || (!isRaceWeek && !worthIt(sp.type, smaller))) { toFlexible(d, 'hardGrowth'); continue; }
        sp.params = smaller; sp.reasons = [{ code: 'hardGrowth', params: {} }];
        measureAt(d);
      }
      // marathon: two key days beside an easy long run, or one beside a long run with race pace, when more would be too hard
      const keyRule = PARAMS.keyDays[goalKey];
      const tooManyKeys = minutes => {
        const keyLong = hasLong() && SESSION_TYPES[byDate.get(longDate).type].key;
        if (!keyRule || isRaceWeek || !keyLong || qualityDates().length + 1 <= keyRule.max) return false;
        const hard = sum(Array.from(byDate.keys()).filter(d => !['race', 'test'].includes(byDate.get(d).family)).map(d => sizeOf.get(d).hard));
        return hard > keyRule.hardShare * minutes;
      };
      const lastQuality = () => qualityDates().sort()[qualityDates().length - 1];
      for (let i = 0; i < 3 && tooManyKeys(target * ep / 60); i++) toFlexible(lastQuality(), 'hardGrowth');
      const fixedKm = () => sum(Array.from(sizeOf.values()).map(x => x.km));
      const minTotal = () => fixedKm() + sum(flexible.map(minKmOf));
      // too much for a small week: shorten the biggest quality session, then drop optional runs, then a
      // quality session, then shorten the long run (intensity is kept as long as possible)
      let guard = 0;
      while (guard++ < 60 && minTotal() > target + 0.25) {
        const qd = qualityDates().sort((a, b) => sizeOf.get(b).km - sizeOf.get(a).km);
        // 0.9.1 (owner): a small week with few days keeps its fast session whole: an easy long run over keepQualityShare of
        // the week gives first (it stays the longest run of the week)
        // (review: strides go first; only when the cut alone makes the week fit and the fast session is worth it; never below
        // the longest run of the last 30 days, so the long-run cap of the next weeks does not shrink; not in a race's specific phase)
        if (kind === 'build' && qd.length && hasLong() && byDate.get(longDate).type === 'long' && isNum(byDate.get(longDate).params.km)
          && !(goalKey !== 'fitness' && phase === 'specific') && worthIt(byDate.get(qd[0]).type, byDate.get(qd[0]).params)) {
          const extra = flexible.find(f => f.extra);
          if (extra) { extra.extra = null; extra.extraKm = 0; continue; }
          const now = sizeOf.get(longDate).km;
          const floorKm = Math.max(longMin, niceFloor(PARAMS.longRun.keepQualityShare * target), sizeOf.get(qd[0]).km + 0.5, o.longestBefore(longDate, PARAMS.longRun.recentDays));
          const nk = niceFloor(now - (minTotal() - target));
          if (nk >= floorKm && nk < now - 0.05 && setLong(nk)) continue;
        }
        // many running days, few km: fewer sensible runs before the fast session is cut
        const spare = flexible.filter(f => !f.keep);
        if (kind !== 'taper' && !isRaceWeek && spare.length > 1 && byDate.size + flexible.length > 4) {
          const x = spare.find(f => f.extra);
          if (x) { x.extra = null; x.extraKm = 0; continue; }
          const victim = spare.slice().sort((a, b) => minKmOf(a) - minKmOf(b) || b.d.localeCompare(a.d))[0];
          flexible.splice(flexible.indexOf(victim), 1);
          continue;
        }
        // (0.9.1: the compact warm-up before a shrink that would leave a token session; coaching review: in a small week before
        // any cut of the main set - a longer warm-up goes first)
        const smallerOf = sp => {
          const smaller = shrinkQuality(sp.type, sp.params);
          if (isNum(sp.params.ext) && sp.params.ext > 0 && smaller) return smaller;
          if ((compactFirst || !smaller || !worthIt(sp.type, smaller)) && !sp.params.compact && COMPACT_TYPES.includes(sp.type)) return Object.assign({}, sp.params, { compact: true, ext: 0, extCd: 0 });
          return smaller;
        };
        const shrinkable = qd.find(d => smallerOf(byDate.get(d)));
        if (shrinkable) { const sp = byDate.get(shrinkable); sp.params = smallerOf(sp); measureAt(shrinkable); continue; }
        // taper weeks keep their frequency: the long run gives first (down to a quarter of the week)
        if (kind === 'taper' && hasLong()) {
          const floorKm = Math.max(longMin, niceFloor(0.25 * target), qd.length ? sizeOf.get(qd[0]).km + 0.5 : 0);      // it stays the longest run
          const now = sizeOf.get(longDate).km;
          const nk = Math.max(floorKm, niceFloor(now - (minTotal() - target)));   // (a 0.1 km step below 8 km)
          if (nk < now && setLong(nk)) continue;
          if (qd.length) { toFlexible(qd[qd.length - 1], 'qualityReduced'); continue; }
        }
        const optional = flexible.filter(f => !f.keep);
        // strides / hill sprints go before a whole run does
        const extra = flexible.find(f => f.extra);
        if (extra) { extra.extra = null; extra.extraKm = 0; continue; }
        if (optional.length > 1 || ((isRaceWeek || testDay) && optional.length)) {
          const victim = optional.find(f => f.dayBeforeRace) || optional.slice().sort((x, y) => minKmOf(x) - minKmOf(y) || y.d.localeCompare(x.d))[0];
          flexible.splice(flexible.indexOf(victim), 1);
          continue;
        }
        if (qd.length) { toFlexible(qd[qd.length - 1], 'qualityReduced'); continue; }
        if (hasLong()) {
          const now = sizeOf.get(longDate).km;
          const nk = niceFloor(Math.max(Math.min(longMin, now), now - (minTotal() - target)));
          if (nk >= now || !setLong(nk)) {
            // a tiny week (after mostly missed ones): the long run alone rather than more than the target
            if (optional.length === 1) { flexible.splice(flexible.indexOf(optional[0]), 1); continue; }
            break;
          }
          continue;
        }
        break;
      }
      dropTokens();
      const maxFar = () => Math.max(0,
        ...Array.from(byDate.keys()).filter(d => d !== longDate && !nearLong(d) && !['race'].includes(byDate.get(d).family)).map(d => sizeOf.get(d).km),
        ...flexible.filter(f => !nearLong(f.d)).map(f => f.alloc));
      const maxOf = f => {
        let m = Math.min(baseMaxOf(f), longSize() - 0.5);
        if (nearLong(f.d)) m = Math.min(m, maxFar() - 0.5);
        return Math.max(minKmOf(f), m);
      };
      flexible.forEach(f => { f.alloc = minKmOf(f); });
      const fill = () => {
        let rest = target - fixedKm() - sum(flexible.map(f => f.alloc));
        let loop = 0;
        while (rest > 0.05 && loop++ < 80) {
          const open = flexible.filter(f => f.alloc < maxOf(f) - 0.02);
          if (!open.length) break;
          const share = rest / open.length;
          for (const f of open) {
            const add = Math.min(share, maxOf(f) - f.alloc);
            f.alloc += add; rest -= add;
          }
        }
        return rest;
      };
      let rest = fill();
      // still short: a main set cut this week gets its reps (then its full warm-up) back first, within the long run and the
      // week's hard minutes (coaching review); then a longer warm-up jog / cool-down on quality days whose main set is
      // whole (below the long run; a compact one too: its km hold the easy run next to the long run), then refill
      const W = PARAMS.warmup;
      const extendable = qualityDates().filter(d => byDate.get(d).type !== 'pyramid');
      const cutBack = d => {
        const sp = byDate.get(d), was = sized.get(d), cur = sp.params;
        if (!was || (sp.reasons || []).some(r => r.code === 'hardGrowth')) return null;
        if (isNum(cur.reps) && isNum(was.reps) && cur.reps < was.reps && cur.m === was.m && cur.km === was.km) return Object.assign({}, cur, { reps: cur.reps + 1 });
        if (isNum(cur.min) && isNum(was.min) && cur.min < was.min) return Object.assign({}, cur, { min: Math.min(was.min, cur.min + (sp.type === 'tempo' ? 5 : 3)) });
        if (cur.compact && !was.compact) { const x = Object.assign({}, cur); delete x.compact; return x; }
        return null;
      };
      const reduced = d => {
        const was = sized.get(d), cur = byDate.get(d).params;
        return !!was && ['reps', 'm', 'km', 'min'].some(f => isNum(was[f]) && isNum(cur[f]) && cur[f] < was[f] - 1e-9);
      };
      if (rest > 0.3) {
        for (const d of extendable) {
          for (let i = 0; i < 8; i++) {
            const next = cutBack(d);
            if (!next) break;
            const sp = byDate.get(d), before = sp.params, km0 = sizeOf.get(d).km;
            sp.params = next;
            const km1 = measureAt(d).km;
            if (km1 - km0 > rest + 0.25 || km1 > longSize() - 0.5 || km1 > S.qualityMaxKm || !hardOk()) { sp.params = before; measureAt(d); break; }
            rest -= km1 - km0;
          }
        }
      }
      const pad = list => {
        const per = rest / list.length;
        for (const d of list) {
          const sp = byDate.get(d);
          const room = Math.min(per, longSize() - 0.5 - sizeOf.get(d).km, S.qualityMaxKm - sizeOf.get(d).km);
          const extSec = Math.min(W.maxWarmupExtSeconds + W.maxCooldownExtSeconds, Math.floor(room * ep / 60) * 60);
          if (extSec < 60) continue;
          const wu = Math.min(W.maxWarmupExtSeconds, Math.round(extSec * 2 / 3 / 60) * 60);
          sp.params = Object.assign({}, sp.params, { ext: wu, extCd: Math.min(W.maxCooldownExtSeconds, extSec - wu) });
          measureAt(d);
        }
        return fill();
      };
      const paddable = extendable.filter(d => !reduced(d));
      if (rest > 0.3 && paddable.length) rest = pad(paddable);
      // (review: a session cut this week whose reps could not come back - hard minutes, long run - still takes the longer jog
      // when the week is still short after the whole ones took theirs: else fitsDays lowered the target of 5-day weeks)
      const cut = extendable.filter(d => reduced(d) && !(isNum(byDate.get(d).params.ext) && byDate.get(d).params.ext > 0));
      if (rest > 0.3 && cut.length) rest = pad(cut);
      flexible.forEach(f => {
        let sp;
        if (f.slot === 'recovery') {
          sp = spec('recovery', { min: clamp(Math.floor(f.alloc * ep / 60), f.dayBeforeRace && !(target < 6) ? 15 : 10, S.recoveryMinutes[1]) }, 'recovery');
        } else {
          const km = Math.max(Math.max(1, Math.min(easyMin, Math.floor((longSize() - 0.1) * 10) / 10)), niceFloor(f.alloc - f.extraKm));
          const why = f.reason ? [{ code: f.reason, params: {} }] : [];
          if (f.extra === 'hillSprints') sp = spec('hillSprints', { km, reps: f.n }, 'easy', why);
          else if (f.extra === 'strides') sp = spec('easy', { km, strides: f.n }, 'easy', why);
          else sp = spec('easy', { km }, 'easy', f.reason ? [{ code: f.reason, params: {} }] : []);
        }
        byDate.set(f.d, sp); measureAt(f.d);
      });
      // easy share >= 75 % of the planned minutes (races and tests not counted)
      const shareOk = () => {
        const list = Array.from(byDate.keys()).filter(d => !['race', 'test'].includes(byDate.get(d).family)).map(d => sizeOf.get(d));
        const total = sum(list.map(x => x.min));
        return total <= 0 || sum(list.map(x => x.hard)) <= (1 - PARAMS.easyShareMin) * total;
      };
      const enforceShare = () => {
        let guard2 = 0;
        while ((!shareOk() || !hardOk()) && guard2++ < 30) {
          // a fast-finish / MP long run gets shorter race-pace parts, else becomes a plain long run
          const keyLong = hasLong() && SESSION_TYPES[byDate.get(longDate).type].key ? longDate : null;
          const qd = qualityDates().concat(keyLong ? [keyLong] : []);
          if (!qd.length) break;
          const d = qd.slice().sort((a, b) => sizeOf.get(b).hard - sizeOf.get(a).hard)[0];
          const sp = byDate.get(d);
          if (d === keyLong) {
            const smaller = shrinkQuality(sp.type, sp.params);
            if (smaller) sp.params = smaller;
            else byDate.set(d, spec('long', { km: sp.params.km }, 'long', sp.reasons.concat([{ code: 'easyShare', params: {} }])));
            measureAt(d);
            continue;
          }
          let smaller = shrinkQuality(sp.type, Object.assign({}, sp.params, { ext: 0, extCd: 0 }));
          if (smaller && !isRaceWeek && !worthIt(sp.type, smaller)) smaller = null;
          if (smaller) {
            sp.params = Object.assign(smaller, { ext: sp.params.ext, extCd: sp.params.extCd });
            sp.reasons = [{ code: 'easyShare', params: {} }];
            measureAt(d);
          } else {
            const e = toEasySpec(Object.assign({}, sp, { minutes: sizeOf.get(d).min }), ctx, 'easyShare');
            e.params = { km: Math.max(1, Math.min(e.params.km, niceFloor(longSize() - 0.5))) };
            byDate.set(d, e); measureAt(d);
            const qi = quality.findIndex(x => x.d === d); if (qi >= 0) quality.splice(qi, 1);
          }
        }
      };
      const weekKm = () => sum(Array.from(sizeOf.values()).map(x => x.km));
      const beforeCuts = weekKm();
      enforceShare();
      // safety net for the two longest runs (>= 60 h apart)
      let guard3 = 0;
      while (canSpread && guard3++ < 10) {
        const list = Array.from(byDate.keys()).map(d => ({ d, km: sizeOf.get(d).km + (sizeOf.get(d).raceKm || 0), s: byDate.get(d) })).sort((a, b) => b.km - a.km || a.d.localeCompare(b.d));
        if (list.length < 2) break;
        const [a, b] = list;
        if (a.km - b.km <= 0.05 || Math.abs(daysBetween(a.d, b.d)) * 24 >= PARAMS.spacing.longestTwoMinHours) break;
        const third = list.find(x => x !== a && x !== b && Math.abs(daysBetween(a.d, x.d)) * 24 >= PARAMS.spacing.longestTwoMinHours);
        const limit = Math.max(easyMin, floor05((third ? third.km : a.km) - 0.5));
        if (sizeOf.get(b.d).min < PARAMS.spacing.longMinutes) break;          // a short run is no second long run
        if (b.s.family === 'quality') {
          const smaller = shrinkQuality(b.s.type, b.s.params);
          if (!smaller || (!isRaceWeek && !worthIt(b.s.type, smaller))) {
            if (isRaceWeek) break;
            const e = toEasySpec(Object.assign({}, b.s, { minutes: sizeOf.get(b.d).min, maxKm: limit }), ctx, 'qualityReduced');
            byDate.set(b.d, e); measureAt(b.d);
            const qi = quality.findIndex(x => x.d === b.d); if (qi >= 0) quality.splice(qi, 1);
            continue;
          }
          b.s.params = smaller; measureAt(b.d); continue;
        }
        if (b.s.type === 'recovery') {
          const min = Math.max(10, Math.floor(limit * ep / 60));
          if (min >= b.s.params.min) break;
          b.s.params = { min };
        } else if (isNum(b.s.params.km) && b.s.family === 'easy') {
          const nk = Math.max(easyMin, floor05(b.s.params.km - (b.km - limit)));
          if (nk >= b.s.params.km) break;
          b.s.params = Object.assign({}, b.s.params, { km: nk });
        } else break;
        measureAt(b.d);
      }
      // the safety net above may have shortened easy runs: check the easy share again
      enforceShare();
      // (review: what the easy share and the safety net took from the fast sessions after the easy runs were sized goes back
      // as easy running, within the caps: first to the easy runs three or more days from the long run, then as a longer
      // warm-up jog on such a fast day - else a 4-5 day week fell short and fitsDays lowered its target in a spiral. Easy
      // running only raises the easy share, and nothing within 60 h of the long run grows.)
      let lost = Math.min(beforeCuts, target) - weekKm();
      if (lost > 0.3 && hasLong()) {
        for (const f of flexible) {
          const sp = byDate.get(f.d);
          if (lost <= 0.3 || nearLong(f.d) || !sp || sp.type !== 'easy' || !isNum(sp.params.km)) continue;
          const km = niceFloor(Math.min(sp.params.km + lost, maxOf(f) - f.extraKm));
          if (km <= sp.params.km + 0.05) continue;
          const was = sizeOf.get(f.d).km;
          sp.params = Object.assign({}, sp.params, { km });
          lost -= measureAt(f.d).km - was;
        }
        for (const d of qualityDates()) {
          const sp = byDate.get(d);
          if (lost <= 0.3 || nearLong(d) || sp.type === 'pyramid') continue;
          const ext0 = (sp.params.ext || 0) + (sp.params.extCd || 0);
          const room = Math.min(lost, longSize() - 0.5 - sizeOf.get(d).km, S.qualityMaxKm - sizeOf.get(d).km);
          const extSec = Math.min(W.maxWarmupExtSeconds + W.maxCooldownExtSeconds, ext0 + Math.floor(room * ep / 60) * 60);
          if (extSec < ext0 + 60) continue;
          const wu = Math.min(W.maxWarmupExtSeconds, Math.round(extSec * 2 / 3 / 60) * 60);
          const was = sizeOf.get(d).km;
          sp.params = Object.assign({}, sp.params, { ext: wu, extCd: Math.min(W.maxCooldownExtSeconds, extSec - wu) });
          lost -= measureAt(d).km - was;
        }
      }
      for (let i = 0; i < 3 && tooManyKeys(sum(Array.from(sizeOf.values()).map(x => x.min))); i++) {
        const d = lastQuality(), sp = byDate.get(d);
        const e = toEasySpec(Object.assign({}, sp, { minutes: sizeOf.get(d).min, maxKm: longSize() - 0.5 }), ctx, 'hardGrowth');
        byDate.set(d, e); measureAt(d);
        const qi = quality.findIndex(x => x.d === d); if (qi >= 0) quality.splice(qi, 1);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- readiness, soften, classify

  /**
   * readiness({ recoveryLogs, runs, today, session, assessment, safety }) -> { level, reasons }
   * Red: ill, pain, fatigue >= 8, soreness >= 7, resting-HR signal, pain >= 4 (or of unknown level, or a run
   * stopped with pain) on a run of the last 3 days and until a pain-free run or safety.painClearedAt, persistent pain. Yellow: recovery <= 2, milder pain on such a run, illness or
   * pain in a check-in of the last 3 days, easy-run efficiency signal. Readiness can only soften a session.
   */
  function readiness(input) {
    const inp = isObject(input) ? input : {};
    const today = inp.today;
    const logs = Array.isArray(inp.recoveryLogs) ? inp.recoveryLogs : [];
    const log = logs.find(l => isObject(l) && l.date === today) || null;
    const R = PARAMS.readiness;
    const red = [], yellow = [];
    if (log) {
      if (log.ill === true) red.push('ill');
      if (log.pain === true) red.push('pain');
      if (isNum(log.fatigue) && log.fatigue >= R.fatigueRed) red.push('fatigue');
      if (isNum(log.soreness) && log.soreness >= R.sorenessRed) red.push('soreness');
      if (isNum(log.readiness) && log.readiness <= R.recoveryYellowMax) yellow.push('lowReadiness');
    }
    if (isDateKey(today)) {
      const since = addDays(today, -R.painDays);
      const runList = (Array.isArray(inp.runs) ? inp.runs : []).filter(r => isObject(r) && isDateKey(runDate(r)) && runDate(r) < today);
      for (const r of runList) {
        if (runDate(r) < since) continue;
        if (painLevelOf(r) === 'mild' && !yellow.includes('runPainMild')) yellow.push('runPainMild');
      }
      // M1: pain of 4 or more stays red until a pain-free run or the runner's confirmation (safety.painClearedAt)
      const painful = runList.filter(r => runDate(r) >= addDays(today, -60));
      if (logs.some(l => isObject(l) && l.pain === true) || painful.some(r => painLevelOf(r) === 'red')) {
        const pain = painStateOn(today, painData(painful, logs, inp.safety));
        if (pain && pain.stage === 'stop') red.push('persistentPain');
        else if (pain && (pain.stage === 'red' || pain.stage === 'rest')) red.push('runPain');
      }
      const logSince = addDays(today, -R.recentLogDays);
      for (const l of logs) {
        if (!isObject(l) || !isDateKey(l.date) || l.date < logSince || l.date >= today) continue;
        if (l.ill === true && !yellow.includes('recentIll')) yellow.push('recentIll');
        if (l.pain === true && !yellow.includes('recentPain')) yellow.push('recentPain');
      }
      const a = isObject(inp.assessment) ? inp.assessment : {};
      const cap = a.zones && a.zones.hr ? a.zones.hr.easyMax : a.hr && a.hr.caps ? a.hr.caps.easyMax : undefined;
      // 0.9 (owner): a very hard run of the last days (effort 9-10 on an easy run, heart rate far over the easy cap):
      // the next key session or long run is shortened, the body is still on it
      const hardSince = addDays(today, -PARAMS.strain.readinessDays);
      if (runList.some(r => runDate(r) >= hardSince && runStrain(r, null, isNum(cap) ? cap : null) === 'veryHard')) yellow.push('hardRun');
      try {
        const F = Fit();
        if (F.restingHrSignal(logs, today).level === 'red') red.push('restingHr');
        if (!inp.dateOnly && Array.isArray(inp.runs) && F.easyEfficiency(inp.runs, today, isNum(cap) ? { hrCap: cap } : {}).elevated) yellow.push('efficiency');
      } catch (e) { /* signals are optional */ }
    }
    if (red.length) return { level: 'red', reasons: red.concat(yellow) };
    if (yellow.length) return { level: 'yellow', reasons: yellow };
    return { level: 'green', reasons: [] };
  }

  /**
   * readinessChoices(session, readiness) -> what the runner may choose for this session today (M10, C3):
   * yellow: ['shorten', 'move']; red: ['easy', 'rest']; green: []. A race is never shortened or moved ([]);
   * a red verdict on it is a warning ('raceRed'). A test is only postponed: ['rest'] on red, [] otherwise.
   */
  function readinessChoices(session, readinessResult) {
    const level = isObject(readinessResult) ? readinessResult.level : 'green';
    const type = isObject(session) && session.softened && SESSION_TYPES[session.softened.from] ? session.softened.from : isObject(session) ? session.type : null;
    const spec = SESSION_TYPES[type];
    if (!spec || level === 'green') return [];
    if (type === 'race') return [];
    if (spec.family === 'race' || spec.family === 'test') return level === 'red' || session.softened ? ['easy', 'rest'] : [];
    if (level === 'red') return ['easy', 'rest'];
    return session.key || session.softened || spec.key || spec.family === 'long' ? ['shorten', 'move'] : [];
  }

  /** The main set of a session: the repeat with the most work, or the longest targeted active step. */
  function shortenParams(session) {
    const f = PARAMS.readiness.shortenFactor;
    const p = Object.assign({}, session.params);
    delete p.name;
    const type = session.type;
    if (isNum(p.reps) && !p.continuous) {
      if (type === 'longMp') { p.reps = Math.max(1, Math.ceil(f * p.reps)); return p; }
      p.reps = Math.max(1, Math.ceil(f * p.reps));
      return p;
    }
    if (type === 'tempo' || type === 'fartlek' || type === 'recovery' || type === 'mediumLong') { p.min = Math.max(type === 'fartlek' ? 6 : 5, Math.round(f * p.min)); return p; }
    if (type === 'halfPace' && p.continuous) { p.km = Math.max(1, round05(f * p.km)); return p; }
    if (type === 'longFastFinish') { p.finishKm = Math.max(1, Math.round(f * p.finishKm)); p.km = Math.max(p.finishKm + 1, round05(f * p.km)); return p; }
    if (type === 'long') { if (isNum(p.min)) p.min = Math.max(20, floor5(f * p.min)); else p.km = Math.max(1, floor05(f * p.km)); return p; }
    if (type === 'easy' || type === 'hillSprints') { p.km = Math.max(1, floor05(f * p.km)); if (p.strides) p.strides = Math.max(1, Math.ceil(f * p.strides)); if (p.reps) p.reps = Math.max(1, Math.ceil(f * p.reps)); return p; }
    if (type === 'pyramid') return null;
    return null;
  }

  /**
   * soften(session, readiness, { choice: 'shorten' | 'move' }) -> Session. Never increases load:
   *   green  -> the session unchanged (copy);
   *   yellow -> shorten: main set to ceil(2/3 x reps) or 2/3 of its duration/distance (default);
   *             move: the same session, softened.to = next day (the UI stores the 'move' override);
   *   red    -> an easy run of at most 30 min (or the original, when that is shorter).
   * Races and tests are never changed.
   */
  function soften(session, readinessResult, options) {
    if (!isObject(session)) return session;
    const r = isObject(readinessResult) ? readinessResult : { level: 'green' };
    const opts = isObject(options) ? options : {};
    const fam = SESSION_TYPES[session.type] ? SESSION_TYPES[session.type].family : null;
    if (r.level === 'green' || fam === 'race' || fam === 'test') return Object.assign({}, session);
    const ctx = session.ctx || makeCtx(null, null, PARAMS.effortPace.fallback, session.locale);
    const extra = { date: session.date, id: session.id, phase: session.phase, slot: session.slot, weekIndex: session.weekIndex };
    // walk to run never becomes a continuous run: an earlier, lighter step (two NHS weeks back), else unchanged
    if (session.type === 'runWalk') {
      if (r.level !== 'red') return Object.assign({}, session);
      const now = walkStep(session.params.week * 3 + session.params.run);
      for (let week = Math.max(0, now.week - 2); week >= 0; week--) {
        const st = walkStep(week * 3);
        if (week < now.week && st.total <= now.total && st.continuous < now.continuous) return buildSession('runWalk', { week, run: 0 }, ctx, Object.assign(extra, { reasons: session.reasons.concat([{ code: 'softenedEasy', params: {} }]), softened: { from: 'runWalk', level: 'red' } }));
      }
      return Object.assign({}, session, { softened: { from: 'runWalk', level: 'red', unchanged: true } });
    }
    let out = null;
    if (r.level === 'yellow' && opts.choice === 'move') {
      out = Object.assign({}, session, { softened: { from: session.type, level: 'yellow', choice: 'move', to: session.date ? addDays(session.date, 1) : null } });
      out.reasons = session.reasons.concat([{ code: 'softenedMove', params: {} }]);
      return out;
    }
    if (r.level === 'yellow') {
      if (!session.key && session.type !== 'long') return Object.assign({}, session);
      const params = shortenParams(session);
      // a shortened fast-finish long run keeps only its easy part
      if (session.type === 'longFastFinish') out = buildSession('long', { km: Math.max(1, floor05(PARAMS.readiness.shortenFactor * session.params.km)) }, ctx, Object.assign(extra, { reasons: session.reasons.concat([{ code: 'softenedShorten', params: {} }]), softened: { from: session.type, level: 'yellow', choice: 'shorten' } }));
      else if (params) out = buildSession(session.type, params, ctx, Object.assign(extra, { reasons: session.reasons.concat([{ code: 'softenedShorten', params: {} }]), softened: { from: session.type, level: 'yellow', choice: 'shorten' } }));
      else out = easyFrom(session, ctx, extra, 'yellow');
    } else {
      out = easyFrom(session, ctx, extra, 'red');
    }
    // safety net: never more load, distance or time than the original
    if (out.loadAU > session.loadAU || out.plannedKm > session.plannedKm + 0.05 || out.plannedMinutes > session.plannedMinutes) {
      const minutes = Math.max(5, Math.min(session.plannedMinutes - 1, PARAMS.readiness.redEasyMinutes));
      out = buildSession('recovery', { min: Math.max(1, minutes) }, ctx, Object.assign(extra, { reasons: session.reasons.concat([{ code: 'softenedEasy', params: {} }]), softened: { from: session.type, level: r.level } }));
      if (out.loadAU > session.loadAU || out.plannedMinutes > session.plannedMinutes) return Object.assign({}, session, { softened: { from: session.type, level: r.level, unchanged: true } });
    }
    return out;
  }
  function easyFrom(session, ctx, extra, level) {
    const minutes = Math.min(PARAMS.readiness.redEasyMinutes, Math.max(10, session.plannedMinutes));
    const km = Math.max(1, floor05(Math.min(session.plannedKm, minutes * 60 / ctx.easyPace, extra.maxKm > 0 ? extra.maxKm : Infinity)));
    return buildSession('easy', { km }, ctx, Object.assign({}, extra, { reasons: session.reasons.concat([{ code: extra.code || 'softenedEasy', params: {} }]), softened: { from: session.type, level } }));
  }

  /**
   * classifyRun(run, session, assessment) -> { outcome, signals, loadAU }
   * outcome: 'unplanned' (no session), 'stopped' / 'partial' (completion or < 80 % of the planned
   * distance), 'harder' / 'easier' (feel, or effort 2+ above / 3+ below the planned RPE, or the average
   * HR over the easy cap on an easy session), else 'completed'. loadAU = effort x minutes (sRPE).
   */
  function classifyRun(run, session, assessment) {
    const signals = [];
    const minutes = isObject(run) && isNum(Number(run.movingSeconds)) ? Number(run.movingSeconds) / 60 : 0;
    const rpe = session && SESSION_TYPES[session.type] ? SESSION_TYPES[session.type].rpe : 4;
    const effort = isObject(run) && isNum(run.effort) ? run.effort : rpe;
    const loadAU = Math.round(effort * minutes);
    if (!isObject(session)) return { outcome: 'unplanned', signals, loadAU };
    if (run.completion === 'stopped') return { outcome: 'stopped', signals: ['completionStopped'], loadAU };
    if (run.completion === 'partial') return { outcome: 'partial', signals: ['completionPartial'], loadAU };
    const fam = SESSION_TYPES[session.type].family;
    // a test or race is often logged without its warm-up and cool-down: the timed part alone is the whole session
    const plannedTrainingKm = session.type === 'timeTrial' && isNum(session.plannedKm) ? Math.min(5, session.plannedKm) : session.plannedKm;
    if (isNum(plannedTrainingKm) && plannedTrainingKm > 0 && runKm(run) < 0.8 * (fam === 'race' ? session.raceKm || plannedTrainingKm : plannedTrainingKm) && run.completion !== 'full') {
      signals.push('short');
      return { outcome: 'partial', signals, loadAU };
    }
    if (run.feel === 'harder') signals.push('feelHarder');
    if (run.feel === 'easier') signals.push('feelEasier');
    if (isNum(run.effort) && fam !== 'race' && fam !== 'test' && run.effort >= rpe + 2) signals.push('effortHigh');
    if (isNum(run.effort) && fam !== 'race' && fam !== 'test' && run.effort <= rpe - 3) signals.push('effortLow');
    const a = isObject(assessment) ? assessment : {};
    const cap = a.zones && a.zones.hr ? a.zones.hr.easyMax : a.hr && a.hr.caps ? a.hr.caps.easyMax : null;
    if ((fam === 'easy' || fam === 'long') && isNum(cap) && isNum(Number(run.averageHeartrate)) && Number(run.averageHeartrate) > cap + 5) signals.push('hrAboveCap');
    if (signals.includes('feelHarder') || (!signals.includes('feelEasier') && (signals.includes('effortHigh') || signals.includes('hrAboveCap')))) return { outcome: 'harder', signals, loadAU };
    if (signals.includes('feelEasier') || signals.includes('effortLow')) return { outcome: 'easier', signals, loadAU };
    return { outcome: 'completed', signals, loadAU };
  }

  // ---------------------------------------------------------------- adaptation

  /** The break that still matters today: going on, or ended within the last 7 days (the longest one). */
  function adaptationCore(o) {
    const plan = o.plan, today = o.today;
    const runs = (o.runs || []).filter(validRun).filter(r => runDate(r) < today);
    const from = plan && isDateKey(plan.startDate) ? addDays(plan.startDate, -28) : null;
    const list = breaksOf(runs, addDays(today, -PARAMS.breakLadder.lookbackDays), today).filter(b => !from || b.lastRun >= from);
    const b = list.slice().sort((x, y) => y.days - x.days)[0] || null;
    const dates = runs.map(runDate).sort();
    const open = dates.length ? Math.max(0, daysBetween(dates[dates.length - 1], today) - 1) : 0;
    return { breakDays: b ? b.days : Math.min(open, PARAMS.breakLadder.continueMaxDays), ladder: b ? b.ladder : 'continue', lastRun: b ? b.lastRun : null, ongoing: b ? b.ongoing : false };
  }

  /**
   * adaptation({ plan, runs, training, today, materialized? }) -> { breakDays, ladder, missedStreak, realign,
   * doseIncrease, attendance }. Uses materialize() for missed sessions and attendance when not given.
   */
  function adaptation(input) {
    const inp = isObject(input) ? input : {};
    const plan = isObject(inp.plan) ? inp.plan : null;
    const today = inp.today;
    const core = adaptationCore({ plan, runs: inp.runs, training: inp.training, today });
    const result = { breakDays: core.breakDays, ladder: core.ladder, missedStreak: 0, realign: false, doseIncrease: false, attendance: null };
    if (!plan || !isDateKey(today)) return result;
    let m = inp.materialized;
    if (!m) {
      try {
        m = materializeLite(inp);
      } catch (e) { m = null; }
    }
    if (!m) return result;
    const past = [];
    const all = (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
    for (const d of all) if (d.session && d.date < today) past.push(d);
    const ma = isObject(m.adaptation) ? m.adaptation : {};
    result.missedStreak = ma.missedStreak || 0;
    result.missedFrom = ma.missedFrom || null;
    result.realign = ma.realign === true;
    if (m.status === 'finished') return result;
    const D = PARAMS.doseIncrease;
    const windowStart = addDays(mondayOf(today), -7 * D.minWeeks);
    const recent = past.filter(d => d.date >= windowStart);
    const done = recent.filter(d => d.status !== 'missed').length;
    result.attendance = recent.length ? round2(done / recent.length) : null;
    const weeksRun = m.weeks.filter(w => addDays(w.start, 6) < today).length;
    const meta = m.meta || {};
    const cooled = (!isDateKey(plan.doseAt) || daysBetween(plan.doseAt, today) >= D.cooldownDays)
      && !Array.from(dismissedKeys(isObject(inp.training) ? inp.training : {}).entries()).some(([k, at]) => k.indexOf('dose:') === 0 && isDateKey(at) && daysBetween(at, today) < D.cooldownDays);
    const roomBeforeRace = !meta.raceDate || daysBetween(today, meta.raceDate) >= D.notBeforeRaceDays;
    const recentBreak = (meta.breaks || []).some(b => daysBetween(b.returnDate, today) < 7 * D.minWeeks);
    const walking = m.walk && !m.walk.graduated;
    if (weeksRun >= D.minWeeks && result.attendance !== null && result.attendance >= D.attendance && cooled && roomBeforeRace && !recentBreak && !walking && m.status === 'active') {
      const runs = (inp.runs || []).filter(validRun);
      let eff = null;
      try { eff = Fit().easyEfficiency(runs, today, {}); } catch (e) { eff = null; }
      const noResponse = !eff || eff.recent === null || eff.sd === null || Math.abs(eff.recent - eff.baseline) < D.noiseSd * eff.sd;
      const painRecent = runs.some(r => runDate(r) >= windowStart && runDate(r) < today && painOf(r) && (painOf(r).level === null || painOf(r).level > 0));
      const logs = (Array.isArray(inp.recoveryLogs) ? inp.recoveryLogs : []).filter(l => isObject(l) && isDateKey(l.date) && l.date <= today)
        .filter(l => l.readiness !== null && l.readiness !== undefined || l.ill !== null && l.ill !== undefined || l.pain !== null && l.pain !== undefined || isNum(l.fatigue))
        .sort((a, b) => a.date.localeCompare(b.date));
      const lastLog = logs[logs.length - 1];
      const lastLevel = lastLog ? readiness({ recoveryLogs: inp.recoveryLogs, runs: [], today: lastLog.date }).level : 'green';
      result.doseIncrease = noResponse && !painRecent && lastLevel === 'green';
    }
    return result;
  }
  function materializeLite(inp) {
    const training = isObject(inp.training) ? inp.training : {};
    return materialize({ plan: inp.plan, assessment: inp.assessment || {}, runs: inp.runs, training: Object.assign({}, training, { plan: inp.plan }), profile: inp.profile,
      recoveryLogs: inp.recoveryLogs || [], plannedWorkouts: inp.plannedWorkouts || [], today: inp.today, locale: inp.locale || 'cs' });
  }

  // ---------------------------------------------------------------- proposals

  /** Zones a score would give with its own basis ({ fromMeters, weeklyKm }), the same as after acceptance (M12). */
  function zonesFor(score, assessment, basis) {
    try {
      const a = isObject(assessment) ? assessment : {};
      const b = isObject(basis) ? basis : {};
      return Fit().zones(score, { weeklyKm: isNum(b.weeklyKm) ? b.weeklyKm : a.weeklyKm ? a.weeklyKm.km : 0, fromMeters: isNum(b.fromMeters) ? b.fromMeters : 5000, hr: a.hr || null });
    } catch (e) { return null; }
  }
  function dismissedKeys(training) {
    return new Map((Array.isArray(training.dismissed) ? training.dismissed : []).filter(d => isObject(d) && typeof d.key === 'string').map(d => [d.key, d.at]));
  }

  // ---- actions of plan proposals (M5): pure, computed here, stored by the app as the plan in place

  const clonePlan = plan => JSON.parse(JSON.stringify(plan));

  /**
   * testDayOptions({ plan, materialized, runs, today, days? }) -> [{ date, reasons: [] }]: days of the next three
   * weeks a re-test may take: running days, not within 14 days before a race or tune-up, not in the return days
   * after a break, not within 2 days after a hard run, not next to a hard session (that session would be dropped).
   */
  function testDayOptions(input) {
    const inp = isObject(input) ? input : {};
    const m = isObject(inp.materialized) ? inp.materialized : null;
    const today = inp.today;
    if (!m || !isDateKey(today)) return [];
    const meta = m.meta || {};
    const days = validDays(inp.days || meta.days);
    const runs = (Array.isArray(inp.runs) ? inp.runs : []).filter(validRun);
    const list = [].concat(...m.weeks.map(w => w.days));
    const keys = list.filter(d => d.session && d.session.key && d.date > today).map(d => d.date);
    const longs = list.filter(d => d.session && SESSION_TYPES[d.session.type].family === 'long').map(d => d.date);
    const T = PARAMS.test;
    const hard = new Set(runs.filter(isHardRun).map(runDate));
    const races = [meta.raceDate].concat(meta.tuneDates || []).filter(Boolean);
    const allOut = runs.filter(isAllOutRun).map(runDate).concat(m.test && m.test.attempt ? [m.test.attempt.date] : []);
    const health = isObject(m.health) ? m.health.state : null;
    if (['stop', 'pain', 'ill'].includes(health)) return [];
    const out = [];
    for (let i = 1; i <= 28; i++) {
      const d = addDays(today, i);
      if (!days.includes(weekdayOf(d)) || longs.includes(d)) continue;
      if (races.some(x => d <= x && daysBetween(d, x) <= T.retestGapDays) || (meta.raceDate && d > meta.raceDate)) continue;
      if ((meta.tuneDates || []).some(x => d > x && daysBetween(x, d) < T.afterRaceGapDays)) continue;
      if ((meta.races || []).some(x => d > x.date && daysBetween(x.date, d) < raceStep(x.km).noAllOut)) continue;
      if (allOut.some(x => d > x && daysBetween(x, d) < T.allOutGapDays)) continue;                        // B3
      if ((meta.breaks || []).some(b => d >= b.returnDate && daysBetween(b.returnDate, d) < (PARAMS.breakLadder.steps.find(x => b.days <= x.maxDays) || {}).noAllOutDays)) continue;
      let bad = false;
      for (let g = 1; g <= T.gapAfterHardDays; g++) if (hard.has(addDays(d, -g))) bad = true;
      if (bad) continue;
      out.push({ date: d, reasons: keys.some(x => x !== d && Math.abs(daysBetween(x, d)) < PARAMS.spacing.keyMinDays) ? ['keySpacing'] : [] });
    }
    return out;
  }
  /** Plan with a re-test on `date` (kept in place: same id, weeks and startDate). */
  function planWithTest(plan, kind, date, today, key) {
    const out = clonePlan(plan);
    out.test = { kind, sessionId: 'plan-' + date, purpose: 'retest', setAt: today };
    if (key) out.test.key = key;
    return out;
  }
  /** Realignment: the coming weeks' stored km become the materialized targets, i.e. what the caps allow from what was run. */
  function realignedPlan(plan, m, today) {
    const out = clonePlan(plan);
    const changed = [];
    out.weeks.forEach((w, i) => {
      const mw = m.weeks[i];
      if (!mw || w.start <= today || !isNum(mw.targetKm) || !isNum(w.plannedKm)) return;
      const km = Math.min(w.plannedKm, round1(mw.targetKm));
      const long = isNum(w.plannedLongKm) ? Math.min(w.plannedLongKm, isNum(mw.longKm) ? mw.longKm : w.plannedLongKm, km) : null;
      if (km < w.plannedKm - 0.05 || (isNum(long) && long < w.plannedLongKm - 0.05)) changed.push({ start: w.start, fromKm: w.plannedKm, toKm: km, fromLongKm: w.plannedLongKm, toLongKm: long });
      w.plannedKm = km;
      w.plannedLongKm = long;
    });
    out.realignedAt = today;
    const peak = list => Math.max(0, ...list.filter(w => isNum(w.plannedKm) && w.start > today).map(w => w.plannedKm));
    return { plan: out, summary: { weeks: changed, weeksChanged: changed.length, fromPeakKm: peak(plan.weeks), toPeakKm: peak(out.weeks) } };
  }
  /**
   * 0.9.1 (owner): rebaseFromRuns(plan, input) -> { plan, kind: 'lift' | 'revert' | 'update', fromKm, toKm, weeks } | null.
   * input: what generate() takes (profile, intake, safety, runs, today, assessment, recoveryLogs, dismissed) plus `training`.
   * A plan made from a declared 0-10 km a week, then an easy 8 km run logged: the coming weeks are lifted to what the last
   * runs show (generate's `fromRuns` for a plan made today). The step is measured against what the plan already asks
   * (its own sessions of the same days by the same yardstick, this week's and next week's targets), so following the plan
   * never lifts it. The coming weeks keep their phase and kind (the recovery rhythm goes on) and only their km scale.
   * The lift remembers the weeks it replaced and the runs it came from (`rebasedFrom`): when one of them is deleted or
   * made shorter or harder within PARAMS.fromRuns.days of the lift, the plan goes back (kind 'revert') and is lifted again
   * from what is left; after that the later runs carry the level and the lift stays (0.9.2). Runs already known when the plan
   * or the last lift was made count on the plan's side, so following the plan after a setup-day run never lifts it.
   * A plan made from declared km (or from a few runs) is also lifted when a 4-week log appears later (a Strava or Health
   * import); a plan made from a log never is (no volume ratchet). Never for a beginner or walk-to-run (PARAMS.rebase).
   */
  function rebaseFromRuns(plan, input, internal) {
    const R = PARAMS.rebase, F = PARAMS.fromRuns;
    if (!isObject(plan) || !isObject(input) || !isDateKey(input.today) || !Array.isArray(plan.weeks) || !isObject(plan.inputs)) return null;
    if (plan.status && plan.status !== 'active') return null;
    const today = input.today;
    const allRuns = (Array.isArray(input.runs) ? input.runs : []).filter(validRun);
    // ---- revert: a run the lift came from is gone, or now shorter or harder than it was
    // a lift older than the fromRuns window is settled: the runs logged since carry the level (0.9.2)
    const fresh = isObject(plan.rebasedFrom) && (!isDateKey(plan.rebasedAt) || daysBetween(plan.rebasedAt, today) <= F.days);
    // (a settled plan's plain lift check never re-enters the revert branch: merge review, a run stored rounded up recursed)
    const from = fresh ? plan.rebasedFrom : null;
    if (from && !(isObject(internal) && internal.settled)) {
      const byId = new Map(allRuns.filter(r => typeof r.id === 'string').map(r => [r.id, r]));
      // (`watch`: off-plan runs that carry a kept lift since a re-check; they count here, not on the lift's yardstick)
      const gone = (Array.isArray(from.runs) ? from.runs : []).concat(Array.isArray(from.watch) ? from.watch : []).some(x => {
        const r = byId.get(x.id);
        // (0.05 km: the stored km is rounded to 0.1, so a 0.15 km run stored as 0.2 is not "shorter" each time)
        return !r || runKm(r) < R.revertShare * x.km - 0.05 || (isNum(r.effort) && r.effort > F.maxEffort && !(isNum(x.effort) && x.effort > F.maxEffort));
      });
      if (gone) {
        const back = clonePlan(plan);
        const old = new Map((Array.isArray(from.weeks) ? from.weeks : []).map(w => [w.start, w]));
        back.weeks.forEach(w => {
          const o = old.get(w.start);
          if (!o || w.start <= today) return;
          w.plannedKm = o.plannedKm; w.plannedLongKm = o.plannedLongKm;
        });
        back.inputs = Object.assign({}, back.inputs, from.inputs);
        for (const k of Object.keys(from.inputs || {})) if (from.inputs[k] === null) delete back.inputs[k];
        delete back.rebasedFrom; delete back.rebasedAt;
        // lifted again from what is left, measured against the restored plan only (its current week is not restored)
        const again = rebaseFromRuns(back, input, { afterRevert: true, base: from.base });
        // the kind follows the coming weeks: the same km again (e.g. a hand-typed run merged into its Strava twin) is an
        // 'update', stored without a word; fewer km a 'revert', more a 'lift'
        const was = plan.inputs.weeklyKm || 0;
        // the same level from what is left (a duplicate deleted, a twin merged): the lifted plan stays as it is, and the
        // lift now comes from the runs that are there
        // (merge review: also when what is left shows more only because the runner followed the lifted plan - its own
        // sessions are on its side of the yardstick - so a deleted duplicate never lifts it; a real lift still comes from
        // the plain lift check on the settled plan)
        // (only when the lifted level is known: a plan whose weeklyKm the store dropped takes the coming-weeks path)
        if (again && isNum(plan.inputs.weeklyKm) && plan.inputs.weeklyKm > 0 && again.toKm > was - 0.5) {
          // the off-plan runs that carry the level now are recorded too, so deleting them inside the window still reverts
          // (the plain lift check first, so a new run is not yet "known" to it; a lift there records it anyway)
          const more = again.toKm >= was + 0.5 ? rebaseFromRuns(settleRebase(plan, allRuns), input, { settled: true }) : null;
          return more || { plan: settleRebase(plan, allRuns, again.plan.rebasedFrom && again.plan.rebasedFrom.runs), kind: 'update', fromKm: round1(was), toKm: round1(was), weeks: [] };
        }
        const comingKm = p => round1(sum(p.weeks.filter(w => w.start > today && isNum(w.plannedKm)).map(w => w.plannedKm)));
        const before = comingKm(plan);
        if (again) {
          const now = comingKm(again.plan);
          const kind = Math.abs(now - before) < 0.05 * Math.max(before, 1) ? 'update' : now < before ? 'revert' : 'lift';
          // (re-review: a lift the runner undid - its dismissal - is not offered again on every sync: the plan stays)
          const tr = isObject(input.training) ? input.training : {};
          const said = dismissedKeys(tr).get('rebase:' + plan.id);
          if (kind === 'lift' && isDateKey(said) && daysBetween(said, today) < R.dismissDays) return { plan: settleRebase(plan, allRuns), kind: 'update', fromKm: round1(was), toKm: round1(was), weeks: [] };
          return Object.assign(again, { kind, fromKm: round1(was) });
        }
        return { plan: back, kind: 'revert', fromKm: round1(was), toKm: round1(back.inputs.weeklyKm || 0), weeks: [] };
      }
    }
    // ---- lift
    const old = plan.inputs;
    if (old.level === 'beginner' || plan.weeks.some(w => w.phase === 'walkToRun')) return null;
    const goal = isObject(plan.goal) ? plan.goal : null;
    if (!goal || goal.type === 'race' && isDateKey(goal.raceDate) && daysBetween(today, goal.raceDate) < 7 * R.minWeeksLeft) return null;
    const training = isObject(input.training) ? input.training : { intake: input.intake, safety: input.safety, fitness: [], dismissed: input.dismissed || [] };
    const said = dismissedKeys(training).get('rebase:' + plan.id);
    // (a dismissal stops new lifts, not the re-check of the lift the runner has: merge review)
    if (isDateKey(said) && daysBetween(said, today) < R.dismissDays && !(isObject(internal) && internal.afterRevert)) return null;
    const days = validDays(old.days).length ? validDays(old.days) : validDays((input.profile || {}).days);
    let g;
    try {
      // the plan's own goal (a proposed race date is on the plan, not on the profile) and running days
      const own = goal.type === 'race' ? { goalType: 'race', goalDistanceKm: goal.meters / 1000, raceDate: goal.raceDate || null, targetSeconds: isNum(goal.targetSeconds) ? goal.targetSeconds : null } : { goalType: 'fitness' };
      const profile = Object.assign({}, input.profile, own, { days });
      g = generate(Object.assign({}, input, { profile, previous: plan, singles: old.singles === true, testDate: null }));
    } catch (e) { return null; }
    // how the plan got its km when it was made: a plan made from a log is never lifted (no volume ratchet); one made from
    // declared km or a few runs is lifted by runs logged after it, and by a 4-week log imported later (Strava, Health)
    const first = isObject(plan.rebasedFrom) && isObject(plan.rebasedFrom.inputs) ? plan.rebasedFrom.inputs : old;
    // (a plan made from a log before 0.9.2 has no weeklySource, but its `habit` comes only from a log)
    const madeFrom = first.weeklySource || (isObject(old.habit) || old.habit ? 'log' : null);
    if (!g || !g.ok || !g.plan || madeFrom === 'log') return null;
    const newSource = g.plan.inputs.weeklySource;   // 'runs' (the last runs) or 'log' (4 weeks of log, imported later)
    if (newSource !== 'runs' && newSource !== 'log') return null;
    const toKm = g.plan.inputs.weeklyKm;
    // what the plan itself asks, by the same yardstick: its sessions of the last 7 days, its longest easy, long or test
    // session of 14 days x the running days, and the targets of this week and the next one
    let asked = isNum(old.weeklyKm) ? old.weeklyKm : 0;
    try {
      const m = materialize({ plan, assessment: input.assessment || {}, runs: allRuns, training: Object.assign({}, training, { plan }), profile: input.profile,
        recoveryLogs: input.recoveryLogs || [], plannedWorkouts: [], today, locale: 'en' });
      const sessions = [].concat(m.pre ? m.pre.days : [], ...m.weeks.map(w => w.days)).filter(d => d.session && d.date <= today && d.date >= addDays(today, -F.days));
      // runs the plan already took into account are on its side too: those its last lift came from, and, once the plan
      // has started, the runs before its first day (the plan was made from them, or they were weighed when logged)
      const last = addDays(today, -7);
      const knownIds = new Set((isObject(plan.rebasedFrom) && Array.isArray(plan.rebasedFrom.runs) ? plan.rebasedFrom.runs : []).map(x => x.id));
      const known = allRuns.filter(r => runDate(r) > last && runDate(r) <= today && !r.planSessionId
        && (knownIds.has(r.id) || (today >= plan.startDate && runDate(r) < plan.startDate)));
      const last7 = sum(sessions.filter(d => d.date > last).map(d => d.session.plannedKm || 0)) + sum(known.map(runKm));
      const one = Math.max(0, ...sessions.filter(d => ['easy', 'long', 'test'].includes(SESSION_TYPES[d.session.type].family)).map(d => d.session.plannedKm || 0));
      const k = m.currentWeek;
      const targets = [k, k + 1].filter(i => i >= 0 && i < m.weeks.length).map(i => m.weeks[i].targetKm).filter(isNum);
      asked = internal && internal.afterRevert
        // after a revert only the restored plan counts: its declared km and its first coming week
        ? Math.max(asked, ...plan.weeks.filter(w => w.start > today && isNum(w.plannedKm)).slice(0, 1).map(w => w.plannedKm))
        : Math.max(asked, last7, one * (1 + F.perDay * (Math.min(days.length, F.maxDays) - 1)), ...targets);
    } catch (e) { return null; }
    if (!(toKm >= asked * R.minFactor + R.minStepKm)) return null;
    // the coming weeks keep their kind and phase; their km scale from the first coming build week to the new level
    const coming = plan.weeks.filter(w => w.start > today && isNum(w.plannedKm));
    const ref = coming.find(w => w.kind === 'build') || coming[0];
    if (!ref) return null;
    // (after a revert the restored weeks scale from what the first lift scaled them from, so no week of growth is lost)
    const base = internal && isNum(internal.base) ? internal.base : Math.max(ref.plannedKm, isNum(old.weeklyKm) ? old.weeklyKm : 0, 1);
    const ratio = Math.min(R.maxRatio, toKm / base);
    if (!(ratio > 1.05)) return null;
    const out = clonePlan(plan);
    const changed = [];
    const before = [];
    out.weeks.forEach(w => {
      if (w.start <= today || !isNum(w.plannedKm)) return;
      before.push({ start: w.start, plannedKm: w.plannedKm, plannedLongKm: isNum(w.plannedLongKm) ? w.plannedLongKm : null });
      const km = round05(w.plannedKm * ratio);
      changed.push({ start: w.start, fromKm: w.plannedKm, toKm: km });
      w.plannedKm = km;
      if (isNum(w.plannedLongKm)) w.plannedLongKm = round1(Math.min(R.longShareMax * km, w.plannedLongKm * ratio));
    });
    const ni = g.plan.inputs;
    out.inputs = Object.assign({}, old, { weeklyKm: round1(toKm), weeklySource: newSource });
    // the longest run: what was really run (today's run too), never the estimate of a new plan
    if (ni.longestSource !== 'estimate' && isNum(ni.longestKm) && !(isNum(old.longestKm) && old.longestKm >= ni.longestKm)) { out.inputs.longestKm = ni.longestKm; out.inputs.longestSource = 'log'; }
    // the runs the lift came from; the plan's own sessions run as asked are not what lifted it
    const fromRunsList = allRuns.filter(r => runDate(r) <= today && runDate(r) >= addDays(today, -F.days) && typeof r.id === 'string' && !r.planSessionId)
      .map(r => ({ id: r.id, km: round1(runKm(r)), effort: isNum(r.effort) ? r.effort : null }));
    // a settled lift (older than the window) is not extended: this lift starts its own record
    const prevFrom = from;
    const pick = (o, keys) => { const x = {}; for (const k of keys) x[k] = o[k] === undefined ? null : o[k]; return x; };
    out.rebasedFrom = prevFrom
      ? Object.assign({}, prevFrom, { runs: prevFrom.runs.filter(x => !fromRunsList.some(y => y.id === x.id)).concat(fromRunsList).slice(-R.maxRuns),
        weeks: prevFrom.weeks.filter(w => w.start > today) })
      : { inputs: pick(old, ['weeklyKm', 'weeklySource', 'longestKm', 'longestSource']), weeks: before, runs: fromRunsList.slice(-R.maxRuns), base: round1(base) };
    out.rebasedAt = today;
    return { plan: out, kind: 'lift', fromKm: round1(isNum(old.weeklyKm) ? old.weeklyKm : 0), toKm: round1(toKm), weeks: changed };
  }
  /**
   * 0.9.2: settleRebase(plan, runs) -> the plan whose lift now comes from the runs as they are (gone ones dropped, the
   * km and effort of the others current), so the same change does not take the lift back again; the plan as it was
   * when there is no lift. After an Undo of a revert, and when what is left shows the same level.
   */
  function settleRebase(plan, runs, add) {
    if (!isObject(plan) || !isObject(plan.rebasedFrom) || !Array.isArray(plan.rebasedFrom.runs)) return plan;
    const byId = new Map((Array.isArray(runs) ? runs : []).filter(validRun).filter(r => typeof r.id === 'string').map(r => [r.id, r]));
    const now = ids => ids.filter(id => byId.has(id)).map(id => {
      const r = byId.get(id);
      return { id, km: round1(runKm(r)), effort: isNum(r.effort) ? r.effort : null };
    });
    const runIds = plan.rebasedFrom.runs.map(x => x.id);
    // `add`: off-plan runs that carry the level now; they go to `watch` (re-review: as `runs` they would count as known
    // on the next lift's yardstick and block a real lift)
    const watchIds = [];
    (Array.isArray(plan.rebasedFrom.watch) ? plan.rebasedFrom.watch : []).concat(Array.isArray(add) ? add : [])
      .forEach(x => { if (isObject(x) && !runIds.includes(x.id) && !watchIds.includes(x.id)) watchIds.push(x.id); });
    const out = clonePlan(plan);
    out.rebasedFrom = Object.assign({}, plan.rebasedFrom, { runs: now(runIds) });
    const watch = now(watchIds.slice(-PARAMS.rebase.maxRuns));
    if (watch.length) out.rebasedFrom.watch = watch; else delete out.rebasedFrom.watch;
    return out;
  }
  /** Dose increase: +10 % km in the coming build weeks (the weekly growth cap still applies), or one more running day. */
  function dosePlan(plan, today, option) {
    const out = clonePlan(plan);
    out.doseAt = today;
    if (option === 'addRun') {
      const days = validDays(plan.inputs && plan.inputs.days);
      if (days.length >= 6) return null;
      let best = null;
      for (let d = 0; d < 7; d++) {
        if (days.includes(d)) continue;
        const gap = Math.min.apply(null, days.map(x => circ(x, d)));
        if (!best || gap > best.gap) best = { d, gap };
      }
      if (!best) return null;
      out.inputs = Object.assign({}, out.inputs, { days: days.concat([best.d]).sort((a, b) => a - b) });
      return { plan: out, day: best.d };
    }
    const step = 1 + PARAMS.doseIncrease.volumeStep;
    out.weeks.forEach(w => { if (w.start > today && isNum(w.plannedKm) && (w.kind === 'build' || w.kind === 'recovery')) w.plannedKm = round05(w.plannedKm * step); });
    return { plan: out };
  }

  /**
   * recentAttempt({ plan, runs, training, profile, assessment, recoveryLogs, today }) -> the newest day under 14 days old on which
   * an all-out test of this plan may have been run, or null (P2; contract §14.17). plan: the stored plan, or a history entry
   * ({ test, attempted }). Every change of a plan (a new one, an accepted proposal) has to carry it on as inputs.attempted:
   * afterwards nobody can tell any more what the old plan showed that day.
   */
  function recentAttempt(input) {
    const inp = isObject(input) ? input : {};
    const today = inp.today;
    if (!isDateKey(today)) return null;
    const young = d => isDateKey(d) && d <= today && daysBetween(d, today) < PARAMS.test.allOutGapDays;
    const prev = isObject(inp.plan) ? inp.plan : {};
    const training = isObject(inp.training) ? inp.training : {};
    const answered = dismissedKeys(training);
    const runs = (Array.isArray(inp.runs) ? inp.runs : []).filter(r => validRun(r) && runDate(r) <= today);
    // what an earlier plan remembered, runs the runner was asked about (whatever the answer), an archived plan's test day
    const tried = [isObject(prev.inputs) ? prev.inputs.attempted : null, prev.attempted].concat(runs.filter(r => answered.has('testRun:' + r.id)).map(runDate));
    if (isObject(prev.test) && prev.test.kind === 'timeTrial' && typeof prev.test.sessionId === 'string') {
      const day = prev.test.sessionId.slice(5);
      if (runs.some(r => runDate(r) === day && (typeof r.planSessionId !== 'string' || r.planSessionId === prev.test.sessionId))) tried.push(day);
    }
    if (Array.isArray(prev.weeks) && prev.weeks.length) {
      const ask = { plan: prev, assessment: inp.assessment, runs: inp.runs, training, profile: inp.profile, recoveryLogs: inp.recoveryLogs };
      // every day with a run on which the plan showed an all-out test, as it was shown that morning
      const daysRun = Array.from(new Set(runs.filter(r => typeof r.planSessionId !== 'string' || r.planSessionId === 'plan-' + runDate(r)).map(runDate)))
        .filter(d => young(d) && !(isDateKey(prev.createdAt) && d < prev.createdAt) && !tried.includes(d));
      for (const d of daysRun) if ((shownOn(ask, d) || {}).type === 'timeTrial') tried.push(d);
      // a test day whose run may still come in (not answered yet, or today): it keeps the next one away as well
      const now = materialize(Object.assign({}, ask, { today, locale: 'cs', weeksAhead: 0, asShown: true }));
      if (now && now.test && now.test.missed) tried.push(now.test.missed);
      if (now && now.today && now.today.type === 'timeTrial') tried.push(today);
    }
    return tried.filter(young).sort().pop() || null;
  }

  /**
   * applyProposal({ plan, proposal, option?, date?, today, attempted? }) -> { ok, plan, error? }. The stored plan after the runner
   * accepts a plan proposal (retest, realign, doseIncrease): the same plan, changed in place (same id, startDate and
   * past weeks), to be saved with normalizePlan. Pace proposals go through acceptFitness instead ('paceProposal').
   *   scheduleTest   `date` must be one of action.options (default action.date), else 'dateInvalid';
   *   chooseDose     `option` is an action.options id ('addRun' | 'addVolume'), else 'optionInvalid'.
   */
  function applyProposal(input) {
    const inp = isObject(input) ? input : {};
    const plan = isObject(inp.plan) ? inp.plan : null;
    const a = isObject(inp.proposal) && isObject(inp.proposal.action) ? inp.proposal.action : null;
    // (recentAttempt of the plan as it was: it stays remembered in the changed one)
    const keep = p => { if (isDateKey(inp.attempted) && isObject(p.inputs)) p.inputs = Object.assign({}, p.inputs, { attempted: inp.attempted }); return p; };
    const fail = error => ({ ok: false, plan: null, error });
    if (!plan || !a || !isDateKey(inp.today)) return fail('proposalInvalid');
    if (a.type === 'acceptFitness') return fail('paceProposal');
    if (a.type === 'scheduleTest') {
      const date = inp.date === undefined || inp.date === null ? a.date : inp.date;
      if (!isDateKey(date) || date <= inp.today || !a.options.some(x => x.date === date)) return fail('dateInvalid');
      return { ok: true, plan: keep(planWithTest(plan, a.kind, date, inp.today, inp.proposal.key)) };
    }
    if (a.type === 'realign') return { ok: true, plan: keep(clonePlan(a.plan)) };
    if (a.type === 'chooseDose') {
      const opt = a.options.find(x => x.id === inp.option);
      return opt ? { ok: true, plan: keep(clonePlan(opt.plan)) } : fail('optionInvalid');
    }
    return fail('proposalInvalid');
  }

  /**
   * testAdvice({ assessment, training, plan, materialized, runs, profile, recoveryLogs, today }) ->
   *   { allowed, kind: 'timeTrial' | 'talkTest' | null, reasons: [codes] }
   * Whether the app may suggest an all-out 5 km now (Home button, library test). reasons: 'screening' (not cleared),
   * 'beginner' (walk-to-run not finished, or a beginner intake), 'planTest' (the plan has its own test pending),
   * 'volume' (5 km all-out is too much for the recent runs), 'race' (14 days before / 10 after a race), 'break',
   * 'readiness' (today is yellow or red, or an illness before), 'pain', 'recentHard' (a hard run in the last 2 days or an
   * all-out one in the last 14).
   */
  function testAdvice(input) {
    const inp = isObject(input) ? input : {};
    const today = inp.today;
    const training = isObject(inp.training) ? inp.training : {};
    const a = isObject(inp.assessment) ? inp.assessment : {};
    const m = isObject(inp.materialized) ? inp.materialized : null;
    const plan = isObject(inp.plan) ? inp.plan : isObject(training.plan) ? training.plan : null;
    const runs = (Array.isArray(inp.runs) ? inp.runs : []).filter(validRun).filter(r => !isDateKey(today) || runDate(r) <= today);
    const reasons = [];
    if (!isDateKey(today)) return { allowed: false, kind: null, reasons: ['screening'] };
    const level = plan && plan.inputs && plan.inputs.level === 'beginner' || isObject(training.intake) && training.intake.level === 'beginner' ? 'beginner' : 'runner';
    if (!allOutAllowed(training.safety, today)) reasons.push('screening');
    if (level === 'beginner' && !(m && m.walk && m.walk.graduated)) reasons.push('beginner');
    if (m && m.test && (m.test.state === 'pending' || m.test.state === 'needsConfirm')) reasons.push('planTest');
    const easyPace = easyPaceOf(a.zones, fallbackPace(runs, today, level === 'beginner'));
    const longest = Fit().longestRecent(runs, today, PARAMS.longRun.recentDays);
    const week = isObject(a.weeklyKm) ? a.weeklyKm.km : null;
    if (!timeTrialFits(longest ? longest.km : null, week, makeCtx(a.zones || null, null, easyPace, 'cs'))) reasons.push('volume');
    const races = m && m.meta ? [m.meta.raceDate].concat(m.meta.tuneDates || []).filter(Boolean) : [];
    if (races.some(x => today <= x && daysBetween(today, x) <= PARAMS.test.retestGapDays || today > x && daysBetween(x, today) < PARAMS.test.afterRaceGapDays)) reasons.push('race');
    if (breaksOf(runs, addDays(today, -35), today).some(b => daysBetween(b.returnDate, today) < b.step.noAllOutDays)) reasons.push('break');
    const r = readiness({ recoveryLogs: inp.recoveryLogs, runs, today, assessment: a, safety: training.safety });
    const health = m && isObject(m.health) ? m.health.state : null;
    if (r.level !== 'green') reasons.push(r.reasons.some(x => /pain/i.test(x)) ? 'pain' : 'readiness');
    else if (['painReturn', 'illReturn', 'doctor'].includes(health)) reasons.push(health === 'painReturn' ? 'pain' : 'readiness');
    if (runs.some(x => daysBetween(runDate(x), today) <= PARAMS.test.gapAfterHardDays && runDate(x) < today && isHardRun(x))
      || runs.some(x => runDate(x) < today && daysBetween(runDate(x), today) < PARAMS.test.allOutGapDays && isAllOutRun(x))
      || (m && m.test && m.test.attempt && daysBetween(m.test.attempt.date, today) < PARAMS.test.allOutGapDays)) reasons.push('recentHard');
    if (!reasons.includes('race') && raceEfforts(countable(runs)).some(x => today > x.date && daysBetween(x.date, today) < x.step.noAllOut)) reasons.push('race');
    const talk = !reasons.includes('readiness') && !reasons.includes('pain');
    return { allowed: reasons.length === 0, kind: reasons.length === 0 ? 'timeTrial' : talk && !reasons.includes('planTest') ? 'talkTest' : null, reasons };
  }

  /**
   * proposals({ assessment, training, runs, plan, today, recoveryLogs?, materialized? }) -> Proposal[]
   * Pending pace and plan changes; declined keys (training.dismissed) never return. Every proposal carries an
   * `action` (contract §4.3): acceptFitness for paces, scheduleTest / realign / chooseDose for the plan.
   */
  function proposals(input) {
    const inp = isObject(input) ? input : {};
    const a = isObject(inp.assessment) ? inp.assessment : {};
    const training = isObject(inp.training) ? inp.training : {};
    const plan = isObject(inp.plan) ? inp.plan : isObject(training.plan) ? training.plan : null;
    const today = inp.today;
    const runs = (Array.isArray(inp.runs) ? inp.runs : []).filter(validRun).filter(r => !isDateKey(today) || runDate(r) <= today);
    const dismissed = dismissedKeys(training);
    const out = [];
    const fitness = Array.isArray(training.fitness) ? training.fitness.filter(e => isObject(e) && isNum(e.score)) : [];
    const last = fitness.length ? fitness[fitness.length - 1] : null;
    const add = p => { if (!dismissed.has(p.key) && !out.some(x => x.key === p.key)) out.push(p); };
    const level = plan && plan.inputs && plan.inputs.level === 'beginner' ? 'beginner' : 'runner';
    let F = null;
    try { F = Fit(); } catch (e) { F = null; }
    const maxAge = F ? F.ANCHOR.maxAgeDays : 183;
    const lastBasis = last && F ? F.paceBasis({ fitness, runs, intake: training.intake }) : null;
    const nowKm = F && isDateKey(today) ? F.basisKm(runs, today, training.intake) : 0;
    /** A pace proposal with the zones it really gives: the candidate's own distance and today's typical week. */
    const pace = (key, kind, toScore, reason, params, ids, basis) => add({
      key, kind, fromScore: last ? last.score : null, toScore, reason, params, evidenceRunIds: ids,
      zonesBefore: last ? zonesFor(last.score, a, lastBasis) : null, zonesAfter: zonesFor(toScore, a, basis),
      action: { type: 'acceptFitness', score: toScore, runIds: ids, fromMeters: basis.fromMeters, weeklyKm: basis.weeklyKm }
    });
    const planProposal = (key, kind, reason, params, action) => add({
      key, kind, fromScore: kind === 'retest' && last ? last.score : null, toScore: null, reason, params, evidenceRunIds: [], zonesBefore: null, zonesAfter: null, action
    });

    // initial: the plan's first test was run (linked or not, early or late), or the plan was made from an anchor not yet accepted
    if (plan && plan.status !== 'archived' && level === 'runner' && F && isDateKey(today)) {
      const since = plan.test && isDateKey(plan.test.setAt) ? plan.test.setAt : plan.createdAt;
      const test = findTestRun(plan, runs, today);
      if (test.run && test.kind === 'timeTrial' && !(plan.test && plan.test.purpose === 'retest') && !fitness.some(e => e.at >= since)) {
        const seconds = Number(test.run.movingSeconds);
        pace('initial:' + test.run.id, 'initial', round2(F.dgScore(seconds, 5000)), 'testLogged', { seconds, meters: 5000, date: runDate(test.run), runId: test.run.id }, [test.run.id], { fromMeters: 5000, weeklyKm: nowKm });
      } else if (!plan.test && a.anchor && a.anchor.primary && isNum(a.candidateScore) && (!last || a.scoreStale) && !(a.anchor.primary.ageDays > maxAge) && !fitness.some(e => e.at >= plan.createdAt)
        && F.plausibleRace(a.anchor.primary.seconds, a.anchor.primary.meters)) {
        const c = a.anchor.primary;
        pace('initial:' + c.runId, 'initial', round2(a.candidateScore), 'anchor', { seconds: c.seconds, meters: c.meters, date: c.date, runId: c.runId }, [c.runId], { fromMeters: c.meters, weeklyKm: nowKm });
      }
    }

    // anchor up / down: a newer race, test or confirmed all-out run than the last accepted change
    if (last && a.anchor && a.anchor.primary && isNum(a.candidateScore) && F && F.plausibleRace(a.anchor.primary.seconds, a.anchor.primary.meters)) {
      const c = a.anchor.primary;
      const used = fitness.some(e => Array.isArray(e.runIds) && e.runIds.includes(c.runId));
      const newer = c.date > last.at || (c.date === last.at && !used);
      const to = round2(a.candidateScore);
      const params = { seconds: c.seconds, meters: c.meters, date: c.date, runId: c.runId };
      const basis = { fromMeters: c.meters, weeklyKm: nowKm };
      if (!used && newer && Math.abs(to - last.score) >= 0.1 && !out.some(x => x.evidenceRunIds.includes(c.runId))) {
        if (to > last.score) pace('anchor:' + c.runId, 'anchorUp', to, 'newAnchor', params, [c.runId], basis);
        else if (!c.floorOnly && c.quality === 1) {
          // never lowered by a run that was not all-out (report §9: "kotva bez závodu automaticky nikdy nesnižovat")
          const run = runs.find(r => r.id === c.runId);
          if (run && run.allOut !== false) pace('anchor:' + c.runId, 'anchorDown', to, 'newAnchor', params, [c.runId], basis);
        }
      }
    }

    // trend +1: 5 quality sessions in a row easier than planned, >= 4 weeks after the last change
    const TU = PARAMS.trendUp;
    if (last && isDateKey(today) && daysBetween(last.at, today) >= TU.minDaysSinceChange) {
      const recentTrend = fitness.some(e => e.source === 'trend' && daysBetween(e.at, today) < TU.cooldownDays)
        || Array.from(dismissed.entries()).some(([k, at]) => k.indexOf('trend:') === 0 && isDateKey(at) && daysBetween(at, today) < TU.cooldownDays);
      const quality = runs.filter(r => runDate(r) > last.at && runDate(r) < today && typeof r.planSessionId === 'string' && ['tempo', 'intervals'].includes(r.type))
        .sort((x, y) => runDate(x).localeCompare(runDate(y)));
      const lastFive = quality.slice(-TU.sessions);
      if (!recentTrend && lastFive.length === TU.sessions && lastFive.every(r => r.completion === 'full' && r.feel === 'easier' && isNum(r.effort) && r.effort <= TU.maxEffort)) {
        pace('trend:' + mondayOf(today), 'trendUp', round2(last.score + TU.step), 'trend', { n: TU.sessions }, lastFive.map(r => r.id), lastBasis || { fromMeters: 5000, weeklyKm: nowKm });
      }
    }

    // plan-driven proposals: re-test, dose increase, realignment, graduation test. None after the race.
    if (plan && plan.status !== 'archived' && isDateKey(today)) {
      let m = isObject(inp.materialized) ? inp.materialized : null;
      if (!m) { try { m = materializeLite({ plan, training, runs, recoveryLogs: inp.recoveryLogs, assessment: a, today, profile: inp.profile }); } catch (e) { m = null; } }
      if (!m || m.status === 'finished') return out;
      const ad = adaptation({ plan, runs, training, today, recoveryLogs: inp.recoveryLogs, assessment: a, materialized: m });
      const days = validDays(plan.inputs && plan.inputs.days);
      const easyPace = m.meta.easyPace;
      const longest = F ? F.longestRecent(runs, today, PARAMS.longRun.recentDays) : null;
      const weekKm = F ? F.typicalWeeklyKm(runs, today, { declaredKm: isObject(training.intake) ? training.intake.weeklyKm : null, weeks: 4 }).km : null;
      const fits = timeTrialFits(longest ? longest.km : null, weekKm, makeCtx(a.zones || null, null, easyPace, 'cs'));
      const cleared = allOutAllowed(training.safety, today);
      if (isObject(m.health) && m.health.state === 'stop') return out;      // nothing to plan until the pain is cleared
      const testOpen = m.test && (m.test.state === 'pending' || m.test.state === 'needsConfirm');
      const offered = new Set([plan.test && plan.test.key].filter(Boolean));
      const recent5k = runs.some(r => daysBetween(runDate(r), today) <= 28 && (r.type === 'test5k' || r.type === 'race' || r.allOut === true) && testProblem(r) === null);
      const offerTest = (key, reason, params) => {
        if (testOpen || offered.has(key) || out.some(x => x.kind === 'retest')) return;
        const options = testDayOptions({ plan, materialized: m, runs, today, days });
        if (!options.length) return;
        const best = options.find(x => !x.reasons.length) || options[0];
        planProposal(key, 'retest', reason, params, { type: 'scheduleTest', kind: 'timeTrial', date: best.date, options });
      };
      if (level === 'runner') {
        // after a long break: choose the day of the check-up test (an automatic one is planned unless declined)
        const b = (m.meta.breaks || []).slice().reverse().find(x => x.days > PARAMS.breakLadder.repeatMaxDays && daysBetween(x.returnDate, today) <= 70);
        const tested = b && (fitness.some(e => e.at >= b.returnDate) || runs.some(r => runDate(r) >= b.returnDate && (r.type === 'test5k' || r.type === 'race') && testProblem(r) === null));
        if (b && !tested) {
          const key = 'retest:' + b.lastRun;
          if (!testOpen && !offered.has(key) && cleared) {
            const autos = [].concat(...m.weeks.map(w => w.days)).filter(d => d.session && d.session.reasons.some(r => r.code === 'retest') && d.date >= today);
            const auto = autos.find(d => d.date > today);
            const autoToday = autos.some(d => d.date === today && !(d.runIds && d.runIds.length));   // it is on the card right now
            const options = testDayOptions({ plan, materialized: m, runs, today, days });
            if (auto && !options.some(x => x.date === auto.date)) options.push({ date: auto.date, reasons: [] });
            options.sort((x, y) => x.date.localeCompare(y.date));
            if (options.length && !autoToday && (auto || fits)) planProposal(key, 'retest', 'longBreak', { days: b.days, n: b.days, date: auto ? auto.date : options[0].date }, { type: 'scheduleTest', kind: auto ? auto.session.type : 'timeTrial', date: auto ? auto.date : options[0].date, options });
          }
        } else if (cleared && fits && m.status === 'active' && !recent5k && !b) {
          if (m.test && (m.test.state === 'givenUp' || m.test.state === 'attempted')) offerTest('retest:givenUp:' + plan.id + (plan.test && plan.test.setAt ? ':' + plan.test.setAt : ''), 'testGivenUp', {});
          else if (!last && !a.anchor && m.test && m.test.state === 'done' && m.test.kind === 'talkTest') offerTest('retest:volume:' + plan.id, 'volumeReady', {});
          else if (last && daysBetween(last.at, today) > maxAge) offerTest('retest:old:' + last.at, 'scoreOld', {});
        }
      } else if (m.walk && m.walk.graduated && cleared && fits && !recent5k && !fitness.some(e => e.at >= m.walk.endsBefore)) {
        offerTest('graduated:' + plan.id, 'graduated', {});
      }
      if (ad.doseIncrease) {
        const options = [];
        const run = dosePlan(plan, today, 'addRun');
        if (run) options.push({ id: 'addRun', day: run.day, days: run.plan.inputs.days.slice(), plan: run.plan });
        options.push({ id: 'addVolume', plan: dosePlan(plan, today, 'addVolume').plan });
        planProposal('dose:' + mondayOf(today), 'doseIncrease', 'noResponse', { pct: Math.round((ad.attendance || 0) * 100), volume: PARAMS.doseIncrease.volumeStep, runs: PARAMS.doseIncrease.extraRuns }, { type: 'chooseDose', options });
      }
      // in the last week before the race there is nothing left to rearrange
      if (ad.realign && !(m.meta.raceDate && daysBetween(today, m.meta.raceDate) < 7)) {
        const r = realignedPlan(plan, m, today);
        planProposal('realign:' + ad.missedFrom, 'realign', 'missedStreak', { n: ad.missedStreak, from: r.summary.fromPeakKm, to: r.summary.toPeakKm, weeks: r.summary.weeksChanged }, { type: 'realign', plan: r.plan, summary: r.summary });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- race day

  /**
   * raceDay({ goal, prediction, zones, firstMarathon, locale }) -> RaceDay: target time and pace (the
   * point prediction; the slower half of the 50 % range when confidence is low or for a first
   * marathon), pacing, warm-up, fuel, caffeine, hydration, heart-rate cap and recovery (report §11).
   */
  function raceDay(input) {
    const inp = isObject(input) ? input : {};
    const goal = isObject(inp.goal) ? inp.goal : {};
    const key = goalKeyOf(goal);
    const meters = isNum(goal.meters) ? goal.meters : GOALS[key];
    const locale = normLocale(inp.locale);
    const pr = isObject(inp.prediction) ? inp.prediction : null;
    const z = isObject(inp.zones) ? inp.zones : null;
    const first = inp.firstMarathon === true && key === 'marathon';
    let seconds = null, slowHalf = false;
    if (pr && isNum(pr.seconds)) {
      seconds = pr.seconds;
      if ((pr.lowConfidence || first) && Array.isArray(pr.p50)) { seconds = (pr.seconds + pr.p50[1]) / 2; slowHalf = true; }
    }
    const pace = seconds !== null ? seconds / (meters / 1000) : null;
    const startKm = key === '10k' ? 2 : key === 'half' || key === 'marathon' ? 5 : 0;
    const pacing = {
      even: key === '5k', startKm, startPace: pace !== null && startKm ? [Math.round(pace), Math.round(pace * 1.03)] : null,
      text: key === '5k' || pace === null ? t('race.pacing.even', null, locale)
        : t('race.pacing.start', { km: startKm, fast: Workouts.format.pace(pace), slow: Workouts.format.pace(pace * 1.03), pace: Workouts.format.pace(pace) }, locale)
    };
    const hr = z && z.hr ? z.hr : null;
    let hrCap = null;
    if (key === 'half' && hr && isNum(hr.lthr)) hrCap = { bpm: Math.round(hr.lthr), untilKm: 5, text: t('race.hrCap.half', { bpm: Math.round(hr.lthr) }, locale) };
    if (key === 'marathon' && hr && isNum(hr.marathonMax)) hrCap = { bpm: Math.round(hr.marathonMax), untilMinutes: [60, 90], text: t('race.hrCap.marathon', { bpm: Math.round(hr.marathonMax) }, locale) };
    const notes = [];
    if (key === 'marathon' && seconds !== null && seconds > 4 * 3600) notes.push({ code: 'hyponatremia', text: t('race.hyponatremia', null, locale) });
    if (first) notes.push({ code: 'firstMarathon', text: t('race.firstMarathon', null, locale) });
    if (key === 'half' || key === 'marathon') notes.push({ code: 'heat', text: t('race.heat', null, locale) });
    return {
      key, meters, seconds: seconds !== null ? Math.round(seconds) : null, pace: pace !== null ? Math.round(pace) : null, slowHalf,
      targetText: seconds !== null ? t(slowHalf ? 'race.targetSlowHalf' : 'race.target', { time: timeLabel(seconds), pace: Workouts.format.pace(pace) }, locale) : null,
      pacing, warmup: { code: key, text: t('race.warmup.' + key, null, locale) }, fuel: { code: key, text: t('race.fuel.' + key, null, locale) },
      caffeine: { code: 'tested', text: t('race.caffeine', null, locale) },
      hydration: { code: 'thirst', text: t('race.hydration', null, locale) }, hrCap,
      recovery: { code: key, easyDays: { '5k': 2, '10k': 5, half: 10, marathon: 7 }[key], retestAfterDays: { '5k': 7, '10k': 7, half: 14, marathon: 21 }[key], text: t('race.recovery.' + key, null, locale) },
      notes
    };
  }

  /**
   * matchRaceResult(entry, runs, { today }?) -> { runId, seconds, residual, course, allOut } | null for a frozen
   * prediction (contract §7.4): the run linked by planSessionId 'plan-<raceDate>', else the type race within
   * ±3 days at the distance ±3 % that is closest to the race date (the day itself first; a later day before an
   * earlier one). With `today`, a run before the race date does not count while the race is still ahead. Recompute
   * it on every change: a corrected, deleted or better matching run gives a new result (or null).
   */
  function matchRaceResult(entry, runs, options) {
    if (!isObject(entry) || !isDateKey(entry.raceDate) || !isNum(entry.meters) || !isNum(entry.seconds)) return null;
    const today = isObject(options) && isDateKey(options.today) ? options.today : null;
    const km = entry.meters / 1000;
    const list = (Array.isArray(runs) ? runs : []).filter(r => validRun(r) && Math.abs(runKm(r) / km - 1) <= 0.03);
    const gap = r => Math.abs(daysBetween(entry.raceDate, runDate(r)));
    const order = (x, y) => gap(x) - gap(y) || runDate(y).localeCompare(runDate(x));
    const run = list.filter(r => r.planSessionId === 'plan-' + entry.raceDate).sort(order)[0]
      || list.filter(r => r.type === 'race' && gap(r) <= 3 && !(today !== null && today <= entry.raceDate && runDate(r) < entry.raceDate)).sort(order)[0];
    if (!run) return null;
    const seconds = Number(run.movingSeconds);
    return { runId: run.id, seconds, residual: Math.log(seconds / entry.seconds), course: run.course || null, allOut: run.allOut === undefined ? null : run.allOut };
  }

  // ---------------------------------------------------------------- validatePlan

  /**
   * validatePlan(materialized, { runs }) -> { ok, violations: [{ code, date, detail }] }
   * The hard rules of §5.2 checked on the derived plan: used by tests and as a runtime guard.
   */
  function validatePlan(materialized, options) {
    const violations = [];
    const add = (code, date, detail) => violations.push({ code, date: date || null, detail: detail || {} });
    if (!isObject(materialized) || !Array.isArray(materialized.weeks)) return { ok: false, violations: [{ code: 'invalid', date: null, detail: {} }] };
    const m = materialized;
    const meta = m.meta || {};
    const asOf = meta.asOf;
    const runs = ((options && options.runs) || []).filter(validRun);
    const allDays = (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days)).concat(m.postRace ? m.postRace.days : []);
    const sessions = allDays.filter(d => d.session).map(d => d.session);
    // workouts, ids, one session per date
    const seen = new Set();
    for (const s of sessions) {
      const v = Workouts.validate(s.workout);
      if (!v.ok) add('workoutInvalid', s.date, { errors: v.errors.map(e => e.code) });
      if (v.fitStepCount > Workouts.LIMITS.maxFitSteps) add('stepLimit', s.date, { count: v.fitStepCount });
      if (Array.from(s.workout.name).length > Workouts.LIMITS.nameMax) add('nameLength', s.date, { name: s.workout.name });
      if (!/^plan-\d{4}-\d{2}-\d{2}$/.test(s.id) || s.workout.id !== s.id || s.workout.source !== 'plan') add('sessionId', s.date, { id: s.id });
      if (seen.has(s.date)) add('duplicateDate', s.date, {});
      seen.add(s.date);
      if (!meta.allOut && (s.type === 'timeTrial' || s.type === 'tuneUp') && !(s.date < asOf)) add('allOut', s.date, { type: s.type });
      // M6: what the health answers still allow
      if (meta.intensity && !(s.date < asOf) && !typeAllowed(s.type, meta.intensity)) add('intensity', s.date, { type: s.type, intensity: meta.intensity });
    }
    // races are never displaced; no test or tune-up in the protected windows of a race (C7, M2, M13)
    const raceSession = meta.raceDate ? allDays.find(d => d.date === meta.raceDate) : null;
    if (meta.raceDate && !(raceSession && raceSession.session && raceSession.session.type === 'race')) add('raceMissing', meta.raceDate, {});
    for (const s of sessions) {
      if (s.date < asOf || !meta.raceDate) continue;
      const left = daysBetween(s.date, meta.raceDate);
      if (s.type === 'timeTrial' && left >= 0 && left <= PARAMS.test.raceGapDays) add('raceWindow', s.date, { type: s.type, left });
      if (s.type === 'tuneUp' && left >= 0 && left < 14) add('raceWindow', s.date, { type: s.type, left });
      if (SESSION_TYPES[s.type].family === 'quality' && left >= 0 && left < PARAMS.raceSharpen.minDaysBefore) add('raceWindow', s.date, { type: s.type, left });
      if (left === 1 && s.type !== 'race' && s.plannedMinutes > 25 && s.reasons.every(r => r.code !== 'override')) add('raceEve', s.date, { type: s.type, minutes: s.plannedMinutes });
      if (SESSION_TYPES[s.type].family === 'long' && left >= 0 && left <= PARAMS.longRun.noLongBeforeRaceDays && s.reasons.every(r => r.code !== 'override')) add('raceWindow', s.date, { type: s.type, left });
    }
    // M8: easy days after a tune-up race
    for (const tu of sessions.filter(s => s.type === 'tuneUp')) {
      const n = PARAMS.tuneUpLimits.easyDaysAfter[tu.params.meters] || 6;
      for (const s of sessions) if (s.date > tu.date && s.date >= asOf && tu.date >= asOf && daysBetween(tu.date, s.date) <= n && SESSION_TYPES[s.type].family === 'quality') add('afterTuneUp', s.date, { tuneUp: tu.date });
    }
    // C1: no quality, test or tune-up in the first days after a break
    for (const b of meta.breaks || []) {
      const step = PARAMS.breakLadder.steps.find(x => b.days <= x.maxDays);
      for (const s of sessions) {
        if (s.date < b.returnDate || s.date < asOf) continue;
        const since = daysBetween(b.returnDate, s.date);
        if (SESSION_TYPES[s.type].family === 'quality' && since < step.noQualityDays) add('afterBreak', s.date, { type: s.type });
        if ((s.type === 'timeTrial' || s.type === 'tuneUp') && since < (s.type === 'tuneUp' && step.noTuneUpDays || step.noAllOutDays)) add('afterBreak', s.date, { type: s.type });
      }
    }
    // long runs vs the longest run of the 30 days before (actual before asOf, planned from asOf)
    const runsByDate = new Map();
    runs.forEach(r => { const d = runDate(r); if (!runsByDate.has(d)) runsByDate.set(d, []); runsByDate.get(d).push(r); });
    const projectedKm = new Map();
    sessions.forEach(s => { if (asOf && s.date >= asOf && !(runsByDate.get(s.date) || []).length) projectedKm.set(s.date, s.plannedKm); });
    const longestBefore = (date, ndays) => {
      const from = addDays(date, -(ndays || PARAMS.longRun.recentDays));
      const dr = meta.declaredLongest;
      let best = 0;
      if (Array.isArray(meta.continuous)) {
        // walk-to-run: only the continuous running part counts; other runs from the end of it on (C6)
        meta.continuous.forEach(([d, km]) => { if (d >= from && d < date) best = Math.max(best, km); });
        const lo = meta.walkEnd && meta.walkEnd > from ? meta.walkEnd : from;
        if (!meta.walkEnd) return best;
        runs.forEach(r => { const d = runDate(r); if (d >= lo && d < date) best = Math.max(best, runKm(r)); });
        projectedKm.forEach((km, d) => { if (d >= lo && d < date) best = Math.max(best, km); });
        return best;
      }
      if (dr && dr.date >= from && dr.date < date) best = dr.km;
      runs.forEach(r => { const d = runDate(r); if (d >= from && d < date) best = Math.max(best, runKm(r)); });
      projectedKm.forEach((km, d) => { if (d >= from && d < date) best = Math.max(best, km); });
      return best;
    };
    // with nothing run or declared in 30 days (C1 hole): the break's own cap, else noHistoryKm
    const emptyCap = date => {
      const b = (meta.breaks || []).filter(x => x.returnDate <= date).slice(-1)[0];
      return b ? Math.max(PARAMS.longRun.minKm, b.longKm) : PARAMS.longRun.noHistoryKm;
    };
    // can the two longest runs be 60 h apart on these days at all? (M10: not on adjacent days)
    const longWd = (weekLayout(meta.days || [], { quality: 0 }).find(x => x.slot === 'long') || {}).weekday;
    const canSpread = !Array.isArray(meta.days) || meta.days.some(d => Math.abs(d - longWd) >= 3);
    for (const w of m.weeks) {
      if (asOf && addDays(w.start, 6) < asOf) continue;      // past weeks are history: they were checked when they were planned
      const ssAll = w.days.filter(d => d.session).map(d => d.session);
      // a session the runner moved over from the week before belongs to that week's volume and shares
      const ss = ssAll.filter(s => !(s.movedFrom && s.movedFrom < w.start) && !s.doneOn);
      for (const s of ssAll) {
        if (s.softened) continue;
        const recent = longestBefore(s.date);
        // M1, M8: the fixed-size all-out sessions fit the runner
        if (s.type === 'timeTrial' && s.date >= asOf && s.plannedKm > PARAMS.test.maxVsLongest * recent + 0.15) add('testSize', s.date, { km: s.plannedKm, recent });
        if (s.type === 'tuneUp' && s.date >= asOf && s.plannedKm > PARAMS.tuneUpLimits.maxVsLongest * recent + 0.15) add('testSize', s.date, { km: s.plannedKm, recent });
        if (SESSION_TYPES[s.type].family !== 'long') continue;
        // runs planned earlier in the same week are shorter than its long run: they do not count as history
        const history = longestBefore(mondayOf(s.date), PARAMS.longRun.recentDays - weekdayOf(s.date));
        const cap = history > 0 ? PARAMS.longRun.recentFactor * recent : Math.max(PARAMS.longRun.recentFactor * recent, emptyCap(s.date));
        // (a past long run that was not run is history: a break seen only later changes what it would have been)
        if (s.plannedKm > cap + 0.15 && (s.date >= asOf || runsByDate.has(s.date))) add('longRecent', s.date, { km: s.plannedKm, recent });
        if (s.type === 'mediumLong') continue;
        if (meta.longCaps && s.plannedKm > meta.longCaps.km + 0.15) add('longCap', s.date, { km: s.plannedKm, cap: meta.longCaps.km });
        if (meta.longCaps && s.plannedMinutes > (meta.longCaps.minutes || Infinity) * 1.02 + 1) add('longCapTime', s.date, { minutes: s.plannedMinutes });
        if (isNum(w.targetKm) && ss.includes(s)) {
          const share = shareCapKm(meta.runsPerWeek || 3, isNum(w.sizeKm) ? w.sizeKm : w.targetKm, meta.goalKey, m.weeks.length - 1 - w.index, w.phase, meta.habitShare);
          // a long run at the minimum size (2 km, or 20 minutes when it is timed) may exceed the share of a tiny week
          const minLong = Math.max(PARAMS.longRun.minKm, isNum(s.params.min) ? 20 * 60 / (meta.easyPace || 420) : 0);
          if (s.plannedKm > Math.max(share, minLong) + 0.15 && meta.runsPerWeek > 1) add('longShare', s.date, { km: s.plannedKm, share });
        }
      }
      // weekly volume: sessions (without races; tests count again since their size has to fit, M1) within the target
      if (isNum(w.targetKm)) {
        // (a past day of the current week counts when something was run on it)
        const planned = sum(ss.filter(s => (!asOf || s.date >= asOf || runsByDate.has(s.date)) && !s.softened && SESSION_TYPES[s.type].family !== 'race' && s.slot !== 'race' && !(s.type === 'talkTest')).map(s => s.plannedKm));   // slot race: a tune-up the runner made an easy run
        if (planned > w.targetKm + (w.kind === 'race' ? 1.5 : 1.0)) add('weekOverTarget', w.start, { planned: round1(planned), target: w.targetKm });
      }
      // quality count and caps, easy share
      const quality = ss.filter(s => SESSION_TYPES[s.type].family === 'quality');
      if (quality.length > Math.min(PARAMS.qualityMax, Math.max(meta.qualityMax || 0, 1))) add('qualityCount', w.start, { count: quality.length });
      if (meta.level === 'beginner' && quality.length) add('beginnerTypes', w.start, { types: quality.map(s => s.type) });
      if (w.phase === 'walkToRun' && ss.some(s => !['runWalk', 'talkTest', 'race'].includes(s.type) && !s.softened)) add('walkToRunTypes', w.start, {});
      if (isNum(w.targetKm)) {
        const capKm = capsFor(isNum(w.sizeKm) ? w.sizeKm : w.targetKm, w.qualityFloorKm);
        for (const s of ss) for (const c of ['T', 'I', 'R', 'HM', 'MP', 'sub']) if (!(s.date < asOf) && s.work && s.work[c] > capKm[c] + 0.05) add('qualityCap', s.date, { cls: c, km: s.work[c], cap: round2(capKm[c]) });
        const training = ss.filter(s => !['race', 'test'].includes(SESSION_TYPES[s.type].family));
        const total = sum(training.map(s => s.plannedMinutes));
        const hard = sum(training.map(s => s.hardMinutes || 0));
        if (total > 0 && (!asOf || w.start >= asOf) && hard > (1 - PARAMS.easyShareMin) * total + 0.5) add('easyShare', w.start, { hard, total });
      }
      // the two longest runs >= 60 h apart
      const byKm = ss.filter(s => s.type !== 'talkTest').map(s => ({ s, km: s.plannedKm + (s.raceKm || 0) })).sort((a, b) => b.km - a.km);      // (the talk test is always 20 minutes)
      // (a long run shortened after the readiness check is no longer the week's longest run)
      const hasLong = ss.some(s => (SESSION_TYPES[s.type].family === 'long' || s.type === 'race') && !s.softened);
      if (hasLong && canSpread && w.phase !== 'walkToRun' && byKm.length >= 2 && byKm[0].km - byKm[1].km > 0.05 && Math.abs(daysBetween(byKm[0].s.date, byKm[1].s.date)) * 24 < PARAMS.spacing.longestTwoMinHours) {
        // the goal race is the longest run of its week wherever it falls; only short runs (<= 40 min) are planned around it (raceEve)
        const aroundRace = byKm.slice(0, 2).some(x => x.s.type === 'race') && byKm.slice(0, 2).some(x => x.s.type !== 'race' && x.s.plannedMinutes <= 41);
        // (past days that were not run are history, as for longRecent)
        const real = byKm.slice(0, 2).every(x => x.s.date >= asOf) && w.days.every(x => !x.note || !['illRest', 'painStop', 'weekDone', 'afterRaceRest', 'skipped', 'rest', 'booked', 'moved', 'displaced'].includes(x.note.code)) && ssAll.every(x => !x.doneOn && !x.softened && !x.reasons.some(r => ['afterIllness', 'recentPain', 'afterRace', 'weekDone', 'recentLong', 'keySpacing'].includes(r.code)))
          && byKm[0].km > PARAMS.sessions.easyMinKm;                  // a week of minimum-size runs has no two long ones
        if (real && w.start >= asOf && ss.some(x => Math.abs(daysBetween(x.date, byKm[0].s.date)) * 24 >= PARAMS.spacing.longestTwoMinHours) && byKm[1].s.plannedMinutes >= PARAMS.spacing.longMinutes && !aroundRace && !byKm[0].s.softened && !byKm[1].s.softened && byKm[0].s.reasons.every(r => r.code !== 'override') && byKm[1].s.reasons.every(r => r.code !== 'override')) {
          add('twoLongest', w.start, { a: byKm[0].s.date, b: byKm[1].s.date });
        }
      }
    }
    // C6: walk-to-run never skips a step (the next session is at most one step after the one before it)
    let prevStep = null;
    for (const s of sessions) {
      if (s.type !== 'runWalk' || s.doneOn) continue;
      if (s.date < asOf) { prevStep = null; continue; }
      if (s.softened) { if (prevStep !== null) prevStep += 1; continue; }      // an easier step today, in place of the next one
      const step = s.params.week * 3 + s.params.run;
      if (prevStep !== null && step > prevStep + 1) add('walkSkip', s.date, { from: prevStep, to: step });
      prevStep = step;
    }
    // key sessions >= 48 h apart
    const keys = sessions.filter(s => s.key && !s.softened && !s.doneOn && !(s.date < asOf)).sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 1; i < keys.length; i++) {
      if (daysBetween(keys[i - 1].date, keys[i].date) < PARAMS.spacing.keyMinDays) add('keySpacing', keys[i].date, { prev: keys[i - 1].date });
    }
    // post-race: no quality within 10 days after the goal race
    if (meta.raceDate) {
      for (const s of sessions) if (s.date > meta.raceDate && daysBetween(meta.raceDate, s.date) < (PARAMS.postRace.firstQualityDays[meta.goalKey] || 10) && SESSION_TYPES[s.type].family === 'quality') add('postRace', s.date, {});
    }
    return { ok: violations.length === 0, violations };
  }

  // ---------------------------------------------------------------- exports

  const api = {
    RULES_VERSION, GOALS, SESSION_TYPES, PARAMS, WALK_TO_RUN, MESSAGES,
    goalOf, gates, planLength, testWindow, generate, weekLayout, materialize, readiness, soften, classifyRun, adaptation, proposals, raceDay, validatePlan,
    // helpers beyond the spec (contract §4.2)
    buildSession, makeCtx, screeningStatus, allOutAllowed, matchRaceResult, capsFor,
    // 0.6 review changes (contract §14)
    doctorState, raceEfforts, habitLong, recentAttempt,
    screeningYes, intensityLevel, readinessChoices, moveTargets, applyProposal, rebaseFromRuns, settleRebase, testDayOptions, testAdvice, findTestRun, walkWeeks
  };
  Object.freeze(api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.VeyvoPlanner = api;
})(globalThis);
