// VEYVO 0.6 plan-engine contract: shared v3 fixture states (docs/plan-engine.md §10).
//
// Every work package codes against these states. They are synthetic: the runs are invented but
// realistic (paces, weekly rhythm, heart rate), and no state holds anyone's real data. `ownerV2`
// only mirrors the *shape* of the owner's profile (9 runs, Tuesday + Sunday, about 16 km a week, a
// 5 km in 21:02 confirmed as all-out).
//
// Usage (CommonJS, like the other tests):
//   const F = require('./fixtures/plan-states.js');
//   const state = F.halfRunner;          // a fresh deep copy on every access, so tests may mutate it
//   const today = F.TODAY.halfRunner;    // the "as of" date the state is meant to be read at
//   F.EXPECT.halfRunner.weeklyKm         // derived inputs the contract defines (checked by plan-contract.test.js)
//
// The stored plan skeletons (`training.plan.weeks`) are hand-built from the PARAMS in
// docs/plan-engine.md so materialize() has realistic input. They are NOT the golden output of
// VeyvoPlanner.generate(); the golden plan is WP-B's own reviewed snapshot.
'use strict';

// ---------------------------------------------------------------- small pure helpers

const DAY_MS = 86400000;
const toKey = ms => new Date(ms).toISOString().slice(0, 10);
const msOf = key => Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
/** 'YYYY-MM-DD' + n days. */
const addDays = (key, n) => toKey(msOf(key) + n * DAY_MS);
const clone = value => JSON.parse(JSON.stringify(value));
const deepFreeze = o => { Object.values(o).forEach(v => { if (v && typeof v === 'object') deepFreeze(v); }); return Object.freeze(o); };

const SCREENING_VERSION = 1;
const CLEARED = [false, false, false, false, false, false, false];

/** The v3 default `training` subtree (what VeyvoStore.DEFAULT_TRAINING() must return). */
function emptyTraining() {
  return {
    intake: { level: null, weeklyKm: null, longestKm: null, weeklyHours: null, injury: null, at: null },
    safety: { screening: null, firstMarathonAdvice: null },
    plan: null,
    history: [],
    fitness: [],
    dismissed: [],
    overrides: [],
    predictions: []
  };
}

/** Top-level keys shared by every fixture, apart from profile, runs, logs and training. */
function baseState(extra) {
  return Object.assign({
    schemaVersion: 3,
    legacyMilestones: [],
    ignoredStravaIds: [],
    ignoredHealthIds: [],
    plannedWorkouts: [],
    exportLog: [],
    theme: 'dark',
    language: 'cs',
    strava: { connected: false, lastSync: null, lastError: null },
    intervals: { enabled: false, lastPush: null, lastError: null },
    health: { enabled: false, lastImport: null, lastError: null },
    ui: { lastSeenVersion: '0.5.0' }
  }, extra);
}

/** Recovery log in its normalized v3 shape (all nine fields present). */
const recovery = (date, sleepHours, fatigue, soreness, readiness, restingHr, more) => Object.assign({
  date, sleepHours, fatigue, soreness, note: '', readiness, ill: readiness === null ? null : false,
  pain: readiness === null ? null : false, restingHr
}, more || {});

/**
 * Plan week rows -> stored skeleton weeks. Row: [phase, kind, plannedKm, plannedLongKm, tuneUp?].
 * plannedKm / plannedLongKm exclude race sessions (tune-up and goal race); see the contract §7.2.
 */
function weeksFrom(startMonday, rows) {
  return rows.map(([phase, kind, plannedKm, plannedLongKm, tuneUp], i) => {
    const week = { start: addDays(startMonday, 7 * i), phase, kind, plannedKm, plannedLongKm };
    if (tuneUp) week.tuneUp = true;
    return week;
  });
}

// Pace (s/km) and heart-rate model per run type for one synthetic runner. A tiny deterministic
// wobble keeps the history from looking machine-made while staying reproducible.
const WOBBLE = [0, 4, -3, 6, -5, 2, -1, 5, -4, 3];
function synthRuns(spec) {
  const out = [];
  spec.weeks.forEach(([monday, rows], w) => {
    rows.forEach(([offset, type, km, extra], r) => {
      const n = out.length;
      const date = addDays(monday, offset);
      const base = spec.pace[type];
      const seconds = extra && extra.movingSeconds ? extra.movingSeconds : Math.round(km * (base + WOBBLE[(w + r) % WOBBLE.length]));
      const run = spec.make({ n, date, type, km, seconds, extra: extra || {}, wobble: WOBBLE[(w * 3 + r) % WOBBLE.length] });
      out.push(run);
    });
  });
  return out;
}

// ---------------------------------------------------------------- ownerV2

/**
 * Shape of the owner's profile after the v2 -> v3 migration, with synthetic runs: 9 manual runs on
 * Tuesday + Sunday, 63.2 km over the 4 complete weeks before 2026-11-27 (15.8 km/week), and the
 * latest 5 km in 21:02 (1262 s), which the runner has confirmed as all-out ("Byl to běh naplno a ve
 * formě?" -> Ano). No plan yet: `training` is the default, so the plan page shows "Vytvořit plán".
 */
function ownerV2() {
  const rows = [
    // date, type, km, seconds, effort, note
    ['2026-10-27', 'easy', 5.4, 1962, 4, ''],
    ['2026-11-01', 'long', 9.0, 3334, 6, ''],
    ['2026-11-03', 'tempo', 6.0, 2012, 7, '3 km v tempu'],
    ['2026-11-08', 'long', 10.2, 3797, 6, ''],
    ['2026-11-10', 'run', 5.0, 1305, 9, ''],          // effort 9, allOut unknown: only a *suggested* candidate
    ['2026-11-15', 'long', 10.8, 4012, 6, ''],
    ['2026-11-17', 'intervals', 6.2, 2048, 8, '5× 600 m'],
    ['2026-11-22', 'long', 10.6, 3958, 6, 'Kopcovitá trasa'],
    ['2026-11-24', 'run', 5.0, 1262, 9, '']           // 21:02, confirmed all-out
  ];
  const runHistory = rows.map(([date, type, distance, movingSeconds, effort, note], i) => ({
    id: 'm-fx-owner-' + (i + 1), source: 'manual', date, startTime: '18:10', type, distance, movingSeconds, effort, note
  }));
  Object.assign(runHistory[8], { allOut: true, course: 'normal' });
  return baseState({
    profile: {
      name: 'Adam', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true,
      goalType: 'race', raceDate: null, birthYear: null
    },
    runHistory,
    recoveryLogs: [],
    training: emptyTraining()
  });
}

// ---------------------------------------------------------------- halfRunner

/**
 * Half marathon on 2027-04-11, Tue/Thu/Sat/Sun, 40 km/week over the 8 complete weeks before
 * 2026-12-01, longest run 14 km. Runs come from Strava with heart rate. The plan was created on
 * 2026-11-27 with a 5 km time trial on Sunday 2026-11-29 (run 25:00, linked by planSessionId), and the
 * runner confirmed the initial paces (score 38.31). Read at 2026-12-01, Tuesday of plan week 1.
 */
function halfRunner() {
  const easy = (o, km) => [o, 'easy', km];
  const weeks = [
    ['2026-09-14', [easy(1, 7.5), [3, 'tempo', 8.5], [5, 'run', 8.0], [6, 'long', 12.0]]],
    ['2026-09-21', [easy(1, 8.0), [3, 'intervals', 8.5], easy(5, 8.0), [6, 'long', 12.5]]],
    ['2026-09-28', [easy(1, 8.0), [3, 'tempo', 9.0], easy(5, 8.0), [6, 'long', 13.0]]],
    // --- the 8 weeks typicalWeeklyKm reads at 2026-12-01: 38 41 40 42 39 41 42 37 = 320 km
    ['2026-10-05', [easy(1, 8.0), [3, 'intervals', 9.0], easy(5, 8.0), [6, 'long', 13.0]]],
    ['2026-10-12', [easy(1, 9.0), [3, 'tempo', 9.5], [5, 'run', 8.5], [6, 'long', 14.0]]],
    ['2026-10-19', [easy(1, 8.5), [3, 'intervals', 9.0], easy(5, 8.5), [6, 'long', 14.0]]],
    ['2026-10-26', [easy(1, 9.0), [3, 'tempo', 10.0], easy(5, 9.0), [6, 'long', 14.0]]],
    ['2026-11-02', [easy(1, 8.0), [3, 'intervals', 9.0], easy(5, 8.5), [6, 'long', 13.5]]],
    ['2026-11-09', [easy(1, 8.5), [3, 'tempo', 10.0], [5, 'run', 8.5], [6, 'long', 14.0]]],
    ['2026-11-16', [easy(1, 9.5), [3, 'intervals', 9.5], easy(5, 9.0), [6, 'long', 14.0]]],
    ['2026-11-23', [easy(1, 10.0), [3, 'tempo', 10.0], easy(5, 8.0),
      [6, 'test5k', 5.0, { movingSeconds: 1500, avg: 178, max: 189, startTime: '09:20', name: 'Test 5 km',
        effort: 10, allOut: true, course: 'normal', planSessionId: 'plan-2026-11-29', feel: 'asPlanned', completion: 'full' }],
      [6, 'easy', 4.0, { startTime: '09:50', name: 'Výklus po testu', effort: 2 }]]]
  ];
  const PACE = { easy: 381, run: 372, long: 392, tempo: 345, intervals: 352, test5k: 300 };
  const HR = { easy: [144, 157], run: [149, 163], long: [147, 161], tempo: [161, 177], intervals: [158, 181], test5k: [178, 189] };
  const EFFORT = { easy: 4, run: 5, long: 6, tempo: 7, intervals: 8, test5k: 10 };
  const NAMES = { easy: 'Lehký běh', run: 'Odpolední běh', long: 'Nedělní dlouhý', tempo: 'Tempo', intervals: 'Intervaly' };
  const runHistory = synthRuns({
    weeks, pace: PACE,
    make: ({ n, date, type, km, seconds, extra, wobble }) => {
      const stravaId = String(16024000 + n * 17);
      const [avg, max] = HR[type];
      const run = {
        id: 'strava-' + stravaId, source: 'strava', date, startTime: extra.startTime || (type === 'long' ? '08:30' : '17:45'),
        type, distance: km, movingSeconds: seconds, effort: extra.effort || EFFORT[type], note: '',
        name: extra.name || NAMES[type], stravaActivityId: stravaId,
        averageHeartrate: extra.avg || avg + Math.round(wobble / 3), elevationGain: type === 'long' ? 110 : 45,
        maxHeartrate: extra.max || max + Math.round(wobble / 2)
      };
      for (const key of ['allOut', 'course', 'planSessionId', 'feel', 'completion']) if (key in extra) run[key] = extra[key];
      return run;
    }
  });
  const tt = runHistory.find(r => r.type === 'test5k');

  const recoveryLogs = [];
  const rest = [51, 50, 52, 50, 49, 51, 50, 52, 51, 50];
  for (let i = 0; i < rest.length; i++) recoveryLogs.push(recovery(addDays('2026-11-20', i), 7.5, 3, 2, 4, rest[i]));
  recoveryLogs.push(recovery('2026-11-30', 7, 5, 4, 3, 53));

  const plan = {
    id: 'pl-2026-11-27-half', createdAt: '2026-11-27', rulesVersion: 1, status: 'active',
    goal: { type: 'race', meters: 21097.5, raceDate: '2027-04-11', targetSeconds: 7200 },
    startDate: '2026-11-30',
    inputs: { level: 'runner', weeklyKm: 40, longestKm: 14, days: [1, 3, 5, 6], weeklyHours: 'lt5', singles: false },
    test: { kind: 'timeTrial', sessionId: 'plan-2026-11-29' },
    // 19 weeks: base 3 / build 7 / specific 7 (1:2:2 of 17), taper 1, race week 1; recovery every 4th
    // week; tune-up 10 km in week 14 (5 weeks before the race).
    weeks: weeksFrom('2026-11-30', [
      ['base', 'build', 40, 12], ['base', 'build', 42, 12.5], ['base', 'build', 44, 13], ['build', 'recovery', 33, 10],
      ['build', 'build', 44, 13], ['build', 'build', 46, 14], ['build', 'build', 48, 14.5], ['build', 'recovery', 36, 11],
      ['build', 'build', 48, 14.5], ['build', 'build', 50, 15], ['specific', 'build', 52, 15.5], ['specific', 'recovery', 39, 12],
      ['specific', 'build', 52, 15.5], ['specific', 'build', 40, null, true], ['specific', 'build', 54, 16],
      ['specific', 'recovery', 40, 12], ['specific', 'build', 54, 16], ['taper', 'taper', 40, 12], ['race', 'race', 29.5, null]
    ])
  };
  const training = emptyTraining();
  training.intake = { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false, at: '2026-11-27' };
  training.safety = { screening: { version: SCREENING_VERSION, at: '2026-11-27', answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null };
  training.plan = plan;
  training.fitness = [{ at: '2026-11-29', score: 38.31, source: 'initial', runIds: [tt.id], fromScore: null }];

  return baseState({
    profile: {
      name: 'Jana', goalDistanceKm: 21.098, targetSeconds: 7200, days: [1, 3, 5, 6], onboarded: true,
      goalType: 'race', raceDate: '2027-04-11', birthYear: 1991
    },
    runHistory,
    recoveryLogs,
    strava: { connected: true, lastSync: '2026-11-30T19:02:11.000Z', lastError: null },
    training
  });
}

// ---------------------------------------------------------------- beginner

/**
 * Cannot run 30 minutes without stopping. Mon/Wed/Sat, run-walk outings of about 2.5 km, only 3 log
 * weeks (so typicalWeeklyKm falls back to the declared 6 km). One health-screening "yes" (a knee
 * that gets worse with exercise), so nothing all-out is ever scheduled. Goal: a 5 km race on
 * 2027-03-07 without a target time. The talk test on Saturday 2026-11-28 is logged, which
 * activates the plan. Read at 2026-11-30, Monday of plan week 1 (NHS walk-to-run week 1).
 */
function beginner() {
  const rows = [
    ['2026-11-09', 'run', 2.4, 1500, 6, 'Střídání běhu a chůze'],
    ['2026-11-14', 'run', 2.6, 1560, 6, ''],
    ['2026-11-18', 'easy', 2.5, 1500, 6, ''],
    ['2026-11-21', 'run', 2.8, 1620, 7, ''],
    ['2026-11-25', 'easy', 2.7, 1560, 6, '']
  ];
  const runHistory = rows.map(([date, type, distance, movingSeconds, effort, note], i) => ({
    id: 'm-fx-beg-' + (i + 1), source: 'manual', date, startTime: '07:15', type, distance, movingSeconds, effort, note
  }));
  runHistory.push({
    id: 'm-fx-beg-6', source: 'manual', date: '2026-11-28', startTime: '09:00', type: 'easy', distance: 2.6,
    movingSeconds: 1200, effort: 5, note: 'Konverzačně, dvakrát krátká chůze', averageHeartrate: 151, maxHeartrate: 163,
    planSessionId: 'plan-2026-11-28', feel: 'asPlanned', completion: 'full'
  });

  const plan = {
    id: 'pl-2026-11-27-beg', createdAt: '2026-11-27', rulesVersion: 1, status: 'active',
    goal: { type: 'race', meters: 5000, raceDate: '2027-03-07', targetSeconds: null },
    startDate: '2026-11-30',
    inputs: { level: 'beginner', weeklyKm: 6, longestKm: 3, days: [0, 2, 5], weeklyHours: 'lt5', singles: false },
    test: { kind: 'talkTest', sessionId: 'plan-2026-11-28' },
    // 14 weeks: NHS walk-to-run weeks 1-9 (time-based, km null, no inserted recovery weeks), then
    // base with a recovery week every 3rd week, one build week and the race week (5 km taper).
    weeks: weeksFrom('2026-11-30', [
      ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null],
      ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null],
      ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null], ['walkToRun', 'build', null, null],
      ['base', 'build', 12, 5], ['base', 'build', 13, 5.5], ['base', 'recovery', 10, 4.5], ['build', 'build', 14, 6],
      ['race', 'race', 8.5, null]
    ])
  };
  const training = emptyTraining();
  training.intake = { level: 'beginner', weeklyKm: 6, longestKm: 3, weeklyHours: 'lt5', injury: false, at: '2026-11-27' };
  training.safety = {
    screening: { version: SCREENING_VERSION, at: '2026-11-27', answers: [false, false, false, true, false, false, false], cleared: false },
    firstMarathonAdvice: null
  };
  training.plan = plan;

  return baseState({
    profile: {
      name: 'Petr', goalDistanceKm: 5, targetSeconds: null, days: [0, 2, 5], onboarded: true,
      goalType: 'race', raceDate: '2027-03-07', birthYear: 1984
    },
    runHistory,
    recoveryLogs: [
      recovery('2026-11-22', 7, 4, 4, null, null),
      recovery('2026-11-29', 8, 3, 3, 4, 64)
    ],
    language: 'en',
    theme: 'light',
    training
  });
}

// ---------------------------------------------------------------- fitnessGoal

/**
 * Goal "Kondice" (no race, no target). Mon/Wed/Sat, 25 km/week over the 8 complete weeks before
 * 2026-12-02, runs from Apple Health (Garmin watch) with heart rate. Anchor: a 10 km race in 55:00 on
 * 2026-10-18, accepted as the initial score (35.77), so the plan has no first test; re-tests are
 * derived every 6 weeks. Week 1 Monday was run as planned; one session is moved by an override.
 * Read at 2026-12-02, Wednesday of plan week 1.
 */
function fitnessGoal() {
  const weeks = [
    ['2026-09-21', [[0, 'easy', 6.0], [2, 'tempo', 6.5], [5, 'long', 9.5]]],
    ['2026-09-28', [[0, 'easy', 6.5], [2, 'intervals', 7.0], [5, 'long', 10.0]]],
    // --- the 8 weeks typicalWeeklyKm reads at 2026-12-02: 24 23 22 25 26 27 27 26 = 200 km
    ['2026-10-05', [[0, 'easy', 7.0], [2, 'tempo', 7.0], [5, 'long', 10.0]]],
    ['2026-10-12', [[0, 'easy', 6.0], [2, 'easy', 7.0],
      [6, 'race', 10.0, { movingSeconds: 3300, avg: 171, max: 183, effort: 10, allOut: true, course: 'normal', startTime: '10:00' }]]],
    ['2026-10-19', [[0, 'easy', 5.0], [2, 'easy', 7.0], [5, 'long', 10.0]]],
    ['2026-10-26', [[0, 'easy', 7.0], [2, 'intervals', 8.0], [5, 'long', 10.0]]],
    ['2026-11-02', [[0, 'easy', 7.0], [2, 'tempo', 8.0], [5, 'long', 11.0]]],
    ['2026-11-09', [[0, 'easy', 7.5], [2, 'intervals', 8.0], [5, 'long', 11.5]]],
    ['2026-11-16', [[0, 'easy', 7.0], [2, 'tempo', 8.5], [5, 'long', 11.5]]],
    ['2026-11-23', [[0, 'easy', 7.0], [2, 'intervals', 8.0], [5, 'long', 11.0]]],
    // --- plan week 1 (current, incomplete)
    ['2026-11-30', [[0, 'easy', 7.0, { planSessionId: 'plan-2026-11-30', feel: 'asPlanned', completion: 'full', effort: 3 }]]]
  ];
  const PACE = { easy: 400, long: 412, tempo: 360, intervals: 372, race: 330 };
  const HR = { easy: [141, 154], long: [145, 158], tempo: [162, 175], intervals: [160, 179], race: [171, 183] };
  const EFFORT = { easy: 4, long: 6, tempo: 7, intervals: 8, race: 10 };
  const hex = n => n.toString(16).toUpperCase().padStart(12, '0');
  const runHistory = synthRuns({
    weeks, pace: PACE,
    make: ({ n, date, type, km, seconds, extra, wobble }) => {
      const healthId = '6F1C2A90-4B7E-4D21-9C3A-' + hex(0x51000 + n);
      const [avg, max] = HR[type];
      const run = {
        id: 'health-' + healthId, source: 'health', date, startTime: extra.startTime || '06:40',
        type, distance: km, movingSeconds: seconds, effort: extra.effort || EFFORT[type], note: '',
        healthId, averageHeartrate: extra.avg || avg + Math.round(wobble / 3), maxHeartrate: extra.max || max + Math.round(wobble / 2),
        sourceName: 'Garmin Connect'
      };
      for (const key of ['allOut', 'course', 'planSessionId', 'feel', 'completion']) if (key in extra) run[key] = extra[key];
      return run;
    }
  });
  const race = runHistory.find(r => r.type === 'race');

  const plan = {
    id: 'pl-2026-11-27-fit', createdAt: '2026-11-27', rulesVersion: 1, status: 'active',
    goal: { type: 'fitness', meters: null, raceDate: null, targetSeconds: null },
    startDate: '2026-11-30',
    inputs: { level: 'runner', weeklyKm: 25, longestKm: 11.5, days: [0, 2, 5], weeklyHours: '5to8', singles: false },
    test: null,
    // Three rolling 4-week blocks (3 build + 1 recovery); materialize continues the pattern after them.
    weeks: weeksFrom('2026-11-30', [
      ['base', 'build', 26, 11.5], ['base', 'build', 27.5, 12], ['base', 'build', 29, 12.5], ['base', 'recovery', 22, 10],
      ['build', 'build', 29, 12.5], ['build', 'build', 30.5, 13], ['build', 'build', 32, 13.5], ['build', 'recovery', 24, 10.5],
      ['build', 'build', 32, 13.5], ['build', 'build', 33, 14], ['build', 'build', 34, 14.5], ['build', 'recovery', 25.5, 11]
    ])
  };
  const training = emptyTraining();
  training.intake = { level: 'runner', weeklyKm: 25, longestKm: 11.5, weeklyHours: '5to8', injury: false, at: '2026-11-27' };
  training.safety = { screening: { version: SCREENING_VERSION, at: '2026-11-27', answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null };
  training.plan = plan;
  training.fitness = [{ at: '2026-11-27', score: 35.77, source: 'initial', runIds: [race.id], fromScore: null }];
  training.overrides = [{ date: '2026-12-05', kind: 'move', to: '2026-12-06', at: '2026-12-02' }];

  return baseState({
    profile: {
      name: 'Eva', goalDistanceKm: 10, targetSeconds: null, days: [0, 2, 5], onboarded: true,
      goalType: 'fitness', raceDate: null, birthYear: null
    },
    runHistory,
    recoveryLogs: [
      recovery('2026-11-28', 6.5, 4, 3, 4, 58),
      recovery('2026-11-29', 7.5, 3, 2, 4, 57),
      recovery('2026-12-01', 7, 3, 2, 5, 56)
    ],
    health: { enabled: true, lastImport: '2026-12-01T20:14:00.000Z', lastError: null },
    training
  });
}

// ---------------------------------------------------------------- marathonLowVolume

/**
 * First marathon on 2027-05-30 from a low base: Tue/Thu/Sun, 22 km/week over the 8 complete weeks
 * before 2026-12-01, longest run 12 km, an injury in the last year (recovery week every 3rd week).
 * Anchor: a half marathon in 2:05:00 on 2026-09-27 (score 34.74), accepted as the initial score.
 * The `weekly30` gate fails (22 km/week) and so does `long90` (the 12 km longest run takes 84 min),
 * so the 26-week plan opens with 8 bridge weeks. Manual runs, heart rate
 * typed in for the race only. Read at 2026-12-01, Tuesday of plan week 1.
 */
function marathonLowVolume() {
  const wk = (tue, thu, sun, thuType) => [[1, 'easy', tue], [3, thuType || 'easy', thu], [6, 'long', sun]];
  const weeks = [
    ['2026-08-31', wk(5.0, 5.0, 9.0)],
    ['2026-09-07', wk(5.5, 5.0, 10.0, 'tempo')],
    ['2026-09-14', wk(6.0, 5.5, 11.0)],
    ['2026-09-21', [[1, 'easy', 5.0], [3, 'easy', 4.0],
      [6, 'race', 21.1, { movingSeconds: 7500, avg: 165, max: 179, effort: 10, allOut: true, course: 'normal', startTime: '09:00', note: 'Půlmaraton' }]]],
    ['2026-09-28', wk(4.0, 5.0, 8.0)],
    // --- the 8 weeks typicalWeeklyKm reads at 2026-12-01: 21 22 23 20 22 23 22 23 = 176 km
    ['2026-10-05', wk(6.0, 6.0, 9.0)],
    ['2026-10-12', wk(6.0, 6.0, 10.0, 'tempo')],
    ['2026-10-19', wk(6.0, 6.0, 11.0)],
    ['2026-10-26', wk(5.0, 5.0, 10.0)],
    ['2026-11-02', wk(6.0, 6.0, 10.0, 'tempo')],
    ['2026-11-09', wk(6.0, 6.0, 11.0)],
    ['2026-11-16', wk(5.0, 5.0, 12.0, 'tempo')],
    ['2026-11-23', wk(6.0, 5.0, 12.0)]
  ];
  const PACE = { easy: 405, long: 420, tempo: 372, race: 355 };
  const EFFORT = { easy: 4, long: 6, tempo: 7, race: 10 };
  const runHistory = synthRuns({
    weeks, pace: PACE,
    make: ({ n, date, type, km, seconds, extra }) => {
      const run = {
        id: 'm-fx-mar-' + (n + 1), source: 'manual', date, startTime: extra.startTime || (type === 'long' ? '08:00' : '19:00'),
        type, distance: km, movingSeconds: seconds, effort: extra.effort || EFFORT[type], note: extra.note || ''
      };
      if (extra.avg) { run.averageHeartrate = extra.avg; run.maxHeartrate = extra.max; }
      for (const key of ['allOut', 'course']) if (key in extra) run[key] = extra[key];
      return run;
    }
  });
  const race = runHistory.find(r => r.type === 'race');

  const plan = {
    id: 'pl-2026-11-28-mar', createdAt: '2026-11-28', rulesVersion: 1, status: 'active',
    goal: { type: 'race', meters: 42195, raceDate: '2027-05-30', targetSeconds: 16200 },
    startDate: '2026-11-30',
    inputs: { level: 'runner', weeklyKm: 22, longestKm: 12, days: [1, 3, 6], weeklyHours: 'lt5', singles: false },
    test: null,
    // 26 weeks: bridge 8, base 3, build 6, specific 6 (1:2:2 of 15), taper 3 (0.75 / 0.55 / 0.40 of
    // the 40 km peak, the last one the race week); recovery every 3rd week (injury); tune-up half
    // marathon in week 20 (6 weeks before the race).
    weeks: weeksFrom('2026-11-30', [
      ['bridge', 'build', 23, 12], ['bridge', 'build', 24.5, 13], ['bridge', 'recovery', 18.5, 10],
      ['bridge', 'build', 25, 13.5], ['bridge', 'build', 26.5, 14.5], ['bridge', 'recovery', 20, 11],
      ['bridge', 'build', 27.5, 15.5], ['bridge', 'build', 29, 16.5],
      ['base', 'recovery', 22, 12.5], ['base', 'build', 30, 17.5], ['base', 'build', 31.5, 18.5],
      ['build', 'recovery', 23.5, 14], ['build', 'build', 32.5, 19.5], ['build', 'build', 34, 21],
      ['build', 'recovery', 25.5, 15.5], ['build', 'build', 35, 22.5], ['build', 'build', 36.5, 24],
      ['specific', 'recovery', 27.5, 18], ['specific', 'build', 37.5, 25.5], ['specific', 'build', 24, null, true],
      ['specific', 'recovery', 28, 20], ['specific', 'build', 39, 27], ['specific', 'build', 40, 28],
      ['taper', 'taper', 30, 22], ['taper', 'taper', 22, 16], ['race', 'race', 16, null]
    ])
  };
  const training = emptyTraining();
  training.intake = { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: 'lt5', injury: true, at: '2026-11-28' };
  training.safety = { screening: { version: SCREENING_VERSION, at: '2026-11-28', answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: '2026-11-28' };
  training.plan = plan;
  training.fitness = [{ at: '2026-11-28', score: 34.74, source: 'initial', runIds: [race.id], fromScore: null }];

  return baseState({
    profile: {
      name: 'Lukáš', goalDistanceKm: 42.195, targetSeconds: 16200, days: [1, 3, 6], onboarded: true,
      goalType: 'race', raceDate: '2027-05-30', birthYear: 1979
    },
    runHistory,
    recoveryLogs: [],
    training
  });
}

// ---------------------------------------------------------------- exports

const BUILDERS = { ownerV2, halfRunner, beginner, fitnessGoal, marathonLowVolume };
const NAMES = Object.freeze(Object.keys(BUILDERS));

/** The date each state is meant to be read at ('today' for assess/materialize). */
const TODAY = Object.freeze({
  ownerV2: '2026-11-27',          // Friday
  halfRunner: '2026-12-01',       // Tuesday, plan week 1
  beginner: '2026-11-30',         // Monday, plan week 1
  fitnessGoal: '2026-12-02',      // Wednesday, plan week 1
  marathonLowVolume: '2026-12-01' // Tuesday, plan week 1
});

/**
 * Derived inputs the contract fixes for each state at TODAY (docs/plan-engine.md §3.4 definitions).
 * weeklyKm: VeyvoFitness.typicalWeeklyKm; longest30Km: longestRecent(...).km; anchorRunId: the
 * highest-weight candidate (null when none); candidateScore: its dgScore to 2 dp; acceptedScore: the
 * last training.fitness score; hrMaxObserved: highest maxHeartrate on candidates in 365 days.
 */
const idOf = (name, pick) => BUILDERS[name]().runHistory.find(pick).id;
const EXPECT = deepFreeze({
  ownerV2: { status: 'anchored', weeklyKm: { km: 15.8, source: 'log', weeksUsed: 4 }, longest30Km: 10.8,
    anchorRunId: 'm-fx-owner-9', candidateScore: 46.95, acceptedScore: null, hrMaxObserved: null,
    flags: ['lowVolume', 'outOfRange'], planWeeks: 0 },
  halfRunner: { status: 'anchored', weeklyKm: { km: 40, source: 'log', weeksUsed: 8 }, longest30Km: 14,
    anchorRunId: idOf('halfRunner', r => r.type === 'test5k'), candidateScore: 38.31, acceptedScore: 38.31, hrMaxObserved: 189,
    planWeeks: 19, tuneUpWeek: 14 },
  beginner: { status: 'beginner', weeklyKm: { km: 6, source: 'declared', weeksUsed: 3 }, longest30Km: 2.8,
    anchorRunId: null, candidateScore: null, acceptedScore: null, hrMaxObserved: null, planWeeks: 14 },
  fitnessGoal: { status: 'anchored', weeklyKm: { km: 25, source: 'log', weeksUsed: 8 }, longest30Km: 11.5,
    anchorRunId: idOf('fitnessGoal', r => r.type === 'race'), candidateScore: 35.77, acceptedScore: 35.77, hrMaxObserved: 183,
    planWeeks: 12 },
  marathonLowVolume: { status: 'anchored', weeklyKm: { km: 22, source: 'log', weeksUsed: 8 }, longest30Km: 12,
    anchorRunId: idOf('marathonLowVolume', r => r.type === 'race'), candidateScore: 34.74, acceptedScore: 34.74, hrMaxObserved: 179,
    planWeeks: 26, tuneUpWeek: 20, failedGates: ['weekly30', 'long90'] }
});

/** Order of the 7 VEYVO health-screening answers (docs/plan-engine.md §8). */
const SCREENING_IDS = Object.freeze(['heart', 'chestPain', 'faintDizzy', 'boneJoint', 'doctorLimit', 'pregnancy', 'recentIllness']);

/** A fresh deep copy of one fixture state. */
function fresh(name) {
  if (!Object.prototype.hasOwnProperty.call(BUILDERS, name)) throw new Error('unknown plan fixture: ' + name);
  return clone(BUILDERS[name]());
}

const api = { NAMES, TODAY, EXPECT, SCREENING_IDS, SCREENING_VERSION, emptyTraining, fresh, addDays };
for (const name of NAMES) Object.defineProperty(api, name, { enumerable: true, get: () => fresh(name) });
module.exports = api;
