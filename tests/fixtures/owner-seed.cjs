// The owner's seed data for the UI tests (tests/ui-harness.cjs) and the store migration tests
// (tests/store-v3.test.js): the 9 runs as VEYVO 0.5 stores them (schema v2, ownerState) and as 0.3
// stored them (no schemaVersion, Czech labels, legacyState). Plain CommonJS, no Electron.
'use strict';

const OWNER_RUNS = [
  ['2026-10-27', 'easy', 5.2, 1830, 4, ''],
  ['2026-10-31', 'intervals', 6.0, 1890, 8, '6× 400 m'],
  ['2026-11-03', 'long', 10.4, 3650, 6, ''],
  ['2026-11-07', 'tempo', 7.0, 2180, 7, ''],
  ['2026-11-10', 'run', 5.0, 1290, 9, ''],
  ['2026-11-14', 'easy', 6.1, 2140, 4, ''],
  ['2026-11-17', 'intervals', 6.5, 2010, 8, ''],
  ['2026-11-21', 'long', 12.0, 4180, 6, 'Kopce v druhé půlce'],
  ['2026-11-24', 'run', 5.0, 1262, 9, '']
];
const CZ_TYPES = { run: 'Běh', easy: 'Lehký běh', long: 'Dlouhý běh', tempo: 'Tempo', intervals: 'Intervaly', test5k: 'Test 5 km', race: 'Závod' };

function ownerState(overrides) {
  return Object.assign({
    schemaVersion: 2,
    profile: { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true },
    runHistory: OWNER_RUNS.map(([date, type, distance, movingSeconds, effort, note], i) => ({
      id: 'm-seed-' + (i + 1), source: 'manual', date, startTime: '18:10', type, distance, movingSeconds, effort, note
    })),
    recoveryLogs: [],
    legacyMilestones: [],
    ignoredStravaIds: [], plannedWorkouts: [], exportLog: [],
    theme: 'dark', language: 'cs',
    strava: { connected: false, lastSync: null, lastError: null },
    intervals: { enabled: false, lastPush: null, lastError: null },
    ui: { lastSeenVersion: null }
  }, overrides || {});
}
/** The same runs as 0.3 stored them: Czech type labels, ISO date-times, 'mm:ss' strings, no schemaVersion. */
function legacyState() {
  return {
    profile: { goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6] },
    runHistory: OWNER_RUNS.map(([date, type, distance, movingSeconds, effort, note], i) => ({
      id: 1761580800000 + i, source: 'manual', date: date + 'T00:00:00', type: CZ_TYPES[type], distance,
      time: Math.floor(movingSeconds / 60) + ':' + String(movingSeconds % 60).padStart(2, '0'), movingSeconds, effort, effortRecorded: true, note
    })).concat([{
      // a Strava import from 0.3: fake-Z local time, no effort
      id: 'strava-9001', source: 'strava', stravaActivityId: '9001', date: '2026-11-25T19:30:00Z', type: 'Běh',
      distance: 3.2, movingSeconds: 1150, time: '19:10', name: 'Večerní běh', effort: null
    }]),
    milestones: [{ date: '2026-11-10', label: '5 km pod 21:30' }],
    recoveryLogs: [{ date: '2026-11-26', sleepHours: 7, fatigue: 5, soreness: 3 }],
    stravaActivityIds: ['9001'], theme: 'light', language: 'cs'
  };
}

module.exports = { OWNER_RUNS, CZ_TYPES, ownerState, legacyState };
