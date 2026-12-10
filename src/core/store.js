/*
 * VeyvoStore - VEYVO state schema v3 (see docs/architecture.md and docs/plan-engine.md §7).
 *
 *   DEFAULT_STATE() / DEFAULT_TRAINING()    fresh v3 state / the default `training` subtree
 *   migrate(raw) / migrateWithReport(raw)   any stored value (legacy 0.3.x, v2, v3, junk) -> v3 state
 *   load(storage, { now, key }) / save(storage, state)
 *   exportBackup(state, nutritionRaw, { appVersion, exportedAt }) / parseBackup(text) / applyBackup
 *   mergeDigest(state, nutrition) / mergeThreeWay(ours, parsed, base)   the account's backup: other devices' changes
 *   mergeRuns(existing, incoming) / importStravaRuns(state, incoming)
 *   importHealthRuns(state, rows, { at }) / healthRunFrom(row) / healthImportSince(state, now)
 *   validateRun, addRun, updateRun, deleteRun, upsertRecovery, deleteRecovery, setProfile, applyUndo
 *   schedulePlanned, unschedulePlanned, logExport, restoreIgnoredStrava, restoreIgnoredHealth
 *   plan engine (v3, undo op 'training'): setIntake, recordScreening, recordFirstMarathonAdvice,
 *   startPlan, updatePlan, archivePlan, acceptFitness, declineProposal, addOverride, removeOverride;
 *   bookkeeping (no undo): freezePrediction, attachPredictionResult
 *
 * v2 -> v3 (0.6.0) only adds: the profile goal fields (goalType 'race', raceDate null, birthYear
 * null), the four readiness fields of every recovery log (null), the default `training` subtree and
 * the optional per-run feedback fields. Nothing of a v2 state is changed or dropped, and load()
 * keeps the untouched v2 string under 'veyvo-state-backup-v2' (a later, different one under
 * '...-v2-2'). 0.5.0 opens a v3 file as 'schema-newer' and keeps it under 'veyvo-state-backup-v3':
 * when 0.6 then loads the v2 file 0.5 saved, it takes the training data back from that copy
 * (restoreTraining, 'training-restored'); settleRestore() frees the key once that is saved.
 *
 * Classic UMD script: no DOM, no network. Nothing reads the clock inside a calculation; "today"
 * is passed as 'YYYY-MM-DD'. (Two I/O conveniences fall back to the clock only when the caller
 * gives nothing: the corrupt-copy timestamp in load() and the 'm-<timestamp>' id in addRun().)
 * Every helper is pure: it returns a new state and never mutates its arguments. Results carry
 * error/warning codes; the UI translates them (cs/en texts in VeyvoStore.MESSAGES, namespace
 * 'store', registered into VeyvoI18n automatically when it is already loaded).
 *
 * Migration never throws and never drops data silently: every dropped or altered record is
 * reported as a warning ({ code, ... }), and load() keeps a copy of the pre-v2 raw string.
 */
(function (root) {
  'use strict';

  const SCHEMA_VERSION = 3;
  const STORAGE_KEY = 'veyvo-state';
  const NUTRITION_KEY = 'veyvo-pre-run-v1';
  const CORRUPT_KEY_PREFIX = 'veyvo-state-corrupt-';
  const MIGRATION_BACKUP_PREFIX = 'veyvo-state-backup-v';
  const RUN_TYPES = Object.freeze(['run', 'easy', 'long', 'tempo', 'intervals', 'test5k', 'race']);
  const LIMITS = Object.freeze({
    maxDistanceKm: 300, maxSeconds: 172800, maxNote: 1000, maxProfileName: 40, maxRunName: 200,
    maxLabel: 200, minGoalKm: 1, maxGoalKm: 100, minTargetSeconds: 60, maxTargetSeconds: 172800,
    maxSleepHours: 24, maxBackupChars: 50 * 1024 * 1024
  });
  // Same activity: same date, |delta km| < 0.15 and |delta s| < 90 (as VeyvoRuns.findDuplicate).
  // Extra guard: two known start times at least 2 hours apart are two different runs.
  const DUPLICATE = Object.freeze({ km: 0.15, seconds: 90, startMinutes: 120 });
  const MIN_PLAUSIBLE_PACE = 120; // s/km; faster than 2:00/km is almost always a typo
  const DEFAULT_DAYS = Object.freeze([1, 6]); // 0 = Monday ... 6 = Sunday; owner: Tuesday + Sunday
  const DEFAULT_GOAL_KM = 5;
  const DEFAULT_TARGET_SECONDS = 1200;

  const STATE_KEYS = ['schemaVersion', 'profile', 'runHistory', 'recoveryLogs', 'training', 'legacyMilestones', 'ignoredStravaIds', 'ignoredHealthIds', 'plannedWorkouts', 'exportLog', 'theme', 'language', 'strava', 'intervals', 'health', 'ui'];
  const LEGACY_KEYS = ['milestones', 'stravaActivityIds', 'stravaConnected', 'stravaLastSync', 'sharedChatUrl'];
  // v3 per-run feedback (docs/plan-engine.md §7.1): optional, written only when the input has them.
  const FEEDBACK_KEYS = ['feel', 'completion', 'pain', 'course', 'allOut', 'planSessionId'];
  // Heart-rate bookkeeping of a run (written only when there is something to say):
  //   hrCleared: HR fields of an imported run the runner emptied - an import never fills them again;
  //   hrOwn: HR fields of a manual / Strava run with a healthId whose value did NOT come from Apple
  //     Health (VeyvoRuns.heartRateSource: without it, HR on such a run counts as Apple Health data);
  //   hrUnsure: true on a run that once belonged to Apple Health (source, id, writing app) but whose
  //     workout id is lost or damaged: its HR counts as Apple Health data, except for the hrOwn fields.
  // separate: true = the runner said this is not the same run as a similar one (VeyvoRuns.countedRuns).
  const HR_FIELDS = Object.freeze(['averageHeartrate', 'maxHeartrate']);
  const RUN_KEYS = ['id', 'source', 'date', 'startTime', 'type', 'distance', 'movingSeconds', 'effort', 'note', 'name', 'stravaActivityId', 'stravaMovingSeconds', 'averageHeartrate', 'elevationGain', 'healthId', 'maxHeartrate', 'sourceName', 'hrCleared', 'hrOwn', 'hrUnsure', 'separate'].concat(FEEDBACK_KEYS);
  const FEELS = Object.freeze(['easier', 'asPlanned', 'harder']);
  const COMPLETIONS = Object.freeze(['full', 'partial', 'stopped']);
  const COURSES = Object.freeze(['fast', 'normal', 'hard', 'very']);
  const PAIN_AREAS = Object.freeze(['knee', 'groin', 'calf', 'foot', 'other']);
  const SESSION_ID_RE = /^plan-(\d{4}-\d{2}-\d{2})$/;
  // v3 training subtree (docs/plan-engine.md §7).
  const TRAINING_KEYS = ['intake', 'safety', 'plan', 'history', 'fitness', 'dismissed', 'overrides', 'predictions'];
  const TRAINING_LIMITS = Object.freeze({ weeks: 60, history: 20, fitness: 100, dismissed: 200, overrides: 500, predictions: 200 });
  const LEVELS = Object.freeze(['runner', 'beginner']);
  const WEEKLY_HOURS = Object.freeze(['lt5', '5to8', 'gt8']);
  const PHASES = Object.freeze(['base', 'build', 'specific', 'taper', 'race', 'walkToRun', 'bridge']);
  const WEEK_KINDS = Object.freeze(['build', 'recovery', 'taper', 'race', 'test']);
  const PLAN_STATUSES = Object.freeze(['active', 'archived']);
  const HISTORY_STATUSES = Object.freeze(['archived', 'finished']);
  const TEST_KINDS = Object.freeze(['timeTrial', 'talkTest']);
  const FITNESS_SOURCES = Object.freeze(['initial', 'race', 'test', 'trend', 'retest', 'revert']);
  const OVERRIDE_KINDS = Object.freeze(['skip', 'move', 'shorten', 'easy', 'rest', 'keepVolume']);
  const GOAL_TYPES = Object.freeze(['race', 'fitness']);
  const SCREENING = Object.freeze({ version: 1, questions: 7 });
  const CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
  // Apple Health (iOS, VeyvoPlatform.health): the first import reads firstImportDays back, later ones
  // start overlapDays before the last import (watch apps often sync a run into Health hours or days
  // later). Two Health workouts with different ids are one run only when they started at most
  // twinStartMinutes apart: two apps (Strava, Garmin Connect, the Workout app) wrote the same run.
  const HEALTH = Object.freeze({ firstImportDays: 90, overlapDays: 7, twinStartMinutes: 10, maxIgnored: 5000, maxSourceName: 80 });
  const HEALTH_ID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
  const LEGACY_RUN_KEYS = ['time', 'effortRecorded'];
  const RECOVERY_KEYS = ['date', 'sleepHours', 'fatigue', 'soreness', 'note', 'readiness', 'ill', 'pain', 'restingHr'];
  const PLANNED_KEYS = ['date', 'templateId'];
  // ignoredStravaIds: Strava activities the runner deleted (never re-imported). plannedWorkouts: one
  // library session per date ({ date, templateId }). exportLog: the newest EXPORT_LOG_MAX exports.
  const MAX_IGNORED_STRAVA = 5000;
  const EXPORT_LOG_MAX = 50;
  const TEMPLATE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
  const EXPORT_FORMAT = /^[a-z0-9][a-z0-9-]{0,19}$/;

  // ---------------------------------------------------------------- small helpers

  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const safeKey = k => k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
  const blank = v => v === undefined || v === null || v === '';
  const filled = v => !blank(v);

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';
  }

  /** Deep copy of JSON-safe data; functions and other exotic values are left out. */
  function cloneJson(value, depth) {
    const d = depth || 0;
    if (d > 32) return undefined;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map(item => { const c = cloneJson(item, d + 1); return c === undefined ? null : c; });
    if (isPlainObject(value)) {
      const out = {};
      for (const k of Object.keys(value)) {
        if (!safeKey(k)) continue;
        const c = cloneJson(value[k], d + 1);
        if (c !== undefined) out[k] = c;
      }
      return out;
    }
    return undefined;
  }

  function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(k => hasOwn(b, k) && deepEqual(a[k], b[k]));
  }

  /** Number from a number or a numeric string ('5', '5.2', '5,2', ' 12 '); NaN otherwise. */
  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (typeof value !== 'string') return NaN;
    const text = value.trim().replace(/\s+/g, '').replace(',', '.');
    return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
  }

  function roundTo(value, digits) {
    const f = Math.pow(10, digits);
    return Math.round(value * f) / f;
  }

  const chars = text => Array.from(text);
  const charLength = text => chars(text).length;
  const truncate = (text, max) => (text.length <= max || charLength(text) <= max ? text : chars(text).slice(0, max).join(''));

  function isDateKey(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    if (y < 1900) return false;
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }

  function todayOf(options) {
    const value = typeof options === 'string' ? options : isPlainObject(options) ? options.today : undefined;
    return typeof value === 'string' && isDateKey(value.trim()) ? value.trim() : null;
  }

  /** 'HH:MM' from 'H:MM', 'HH:MM' or 'HH:MM:SS'; null when not a valid clock time. */
  function normalizeClock(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    return h <= 23 && min <= 59 ? String(h).padStart(2, '0') + ':' + m[2] : null;
  }
  const clockMinutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

  /** Seconds from 'm:ss', 'mm:ss', 'mmm:ss' or 'h:mm:ss'; null when malformed (range not checked). */
  function parseClockDuration(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
    if (!m) return null;
    const a = Number(m[1]), b = Number(m[2]), c = m[3] === undefined ? null : Number(m[3]);
    if (b > 59 || (c !== null && c > 59)) return null;
    return c === null ? a * 60 + b : a * 3600 + b * 60 + c;
  }

  /** Whole seconds in (0, 48 h] from a number, numeric string or clock string; null otherwise. */
  function durationFrom(value) {
    if (blank(value)) return null;
    const raw = typeof value === 'string' && value.indexOf(':') >= 0 ? parseClockDuration(value) : toNumber(value);
    if (raw === null || !Number.isFinite(raw)) return null;
    const seconds = Math.round(raw);
    return seconds > 0 && seconds <= LIMITS.maxSeconds ? seconds : null;
  }

  /** Whole seconds in (0, 48 h] from a clock string only ('21' alone is ambiguous: minutes or seconds). */
  function clockDurationFrom(value) {
    const seconds = parseClockDuration(value);
    return seconds !== null && seconds > 0 && seconds <= LIMITS.maxSeconds ? seconds : null;
  }

  function foldLabel(value) {
    return String(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  const TYPE_ALIASES = (function () {
    const map = Object.create(null);
    const add = (code, labels) => labels.forEach(label => { map[foldLabel(label)] = code; });
    add('run', ['run', 'Běh', 'Running', 'Trail run', 'Virtual run']);
    add('easy', ['easy', 'Lehký běh', 'Lehký', 'Easy run', 'Regenerační běh', 'Recovery run']);
    add('long', ['long', 'Dlouhý běh', 'Dlouhý', 'Long run']);
    add('tempo', ['tempo', 'Tempo run', 'Tempový běh']);
    add('intervals', ['intervals', 'Intervaly', 'Interval', 'Intervalový trénink']);
    add('test5k', ['test5k', 'Test 5 km', 'Test 5km', 'Test na 5 km', '5 km test', '5k test']);
    add('race', ['race', 'Závod', 'Závody']);
    return map;
  })();
  /** Run type code from a code or a (legacy Czech / English) label; null when unknown. */
  function typeCode(value) {
    if (RUN_TYPES.indexOf(value) >= 0) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    const code = TYPE_ALIASES[foldLabel(value)];
    return code === undefined ? null : code;
  }

  function cleanStravaId(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
  }
  function stravaIdOf(run) {
    const direct = cleanStravaId(run.stravaActivityId);
    if (direct !== null) return direct;
    if (typeof run.id === 'string' && /^strava-./.test(run.id.trim())) return cleanStravaId(run.id.trim().slice(7));
    if (run.source === 'strava') {
      const id = cleanStravaId(run.id);
      if (id !== null && /^\d+$/.test(id)) return id;
    }
    return null;
  }

  /** An Apple Health workout id (HKWorkout UUID, upper case like Swift's uuidString) or null. */
  function cleanHealthId(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim().toUpperCase();
    return HEALTH_ID_RE.test(text) ? text : null;
  }
  /** run.healthId, or the id of a 'health-<uuid>' run from Apple Health; null otherwise. */
  function healthIdOf(run) {
    const direct = cleanHealthId(run.healthId);
    if (direct !== null) return direct;
    // the id alone is enough: whatever the source says by now, this record came from Apple Health
    if (typeof run.id === 'string' && /^health-./.test(run.id.trim())) return cleanHealthId(run.id.trim().slice(7));
    return null;
  }

  // Run ids are used as object keys (VeyvoRuns.runNotes, UI lookups): never an Object.prototype name.
  const RESERVED_IDS = new Set(Object.getOwnPropertyNames(Object.prototype).concat(['__proto__', 'prototype']));
  function cleanId(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return 'm-' + String(value);
    if (typeof value !== 'string') return null;
    const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!text || text.length > 120) return null;
    return /^\d+$/.test(text) || RESERVED_IDS.has(text) ? 'm-' + text : text;
  }
  function idHint(value) {
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? String(value) : null;
  }

  function textOrNull(value, max) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text ? truncate(text, max) : null;
  }
  function isoOrNull(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 8.64e15) return new Date(value).toISOString();
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(text) && isDateKey(text.slice(0, 10)) ? text : null;
  }
  function cleanName(value) {
    return value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  }
  function languageOf(value) {
    return typeof value === 'string' && /^en\b/i.test(value.trim()) ? 'en' : 'cs';
  }

  function copyExtras(target, source, known) {
    for (const k of Object.keys(source)) {
      if (!safeKey(k) || known.indexOf(k) >= 0 || hasOwn(target, k)) continue;
      const value = cloneJson(source[k]);
      if (value !== undefined) target[k] = value;
    }
    return target;
  }

  function warn(warnings, code, details) {
    if (warnings) warnings.push(Object.assign({ code: code }, details || {}));
  }

  // ---------------------------------------------------------------- defaults

  /** The v3 default `training` subtree (docs/plan-engine.md §7.1); a fresh copy every time. */
  function DEFAULT_TRAINING() {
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

  function DEFAULT_STATE() {
    return {
      schemaVersion: SCHEMA_VERSION,
      profile: {
        name: '', goalDistanceKm: DEFAULT_GOAL_KM, targetSeconds: DEFAULT_TARGET_SECONDS, days: DEFAULT_DAYS.slice(), onboarded: false,
        goalType: 'race', raceDate: null, birthYear: null
      },
      runHistory: [],
      recoveryLogs: [],
      training: DEFAULT_TRAINING(),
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
      ui: { lastSeenVersion: null }
    };
  }

  // ---------------------------------------------------------------- runs

  function compareRuns(a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const sa = a.startTime || '', sb = b.startTime || '';
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  /** Chronological (date, then start time; stable for equal keys). */
  function sortRuns(runs) {
    return runs.map((run, i) => ({ run, i })).sort((x, y) => compareRuns(x.run, y.run) || x.i - y.i).map(e => e.run);
  }

  /**
   * One stored run -> canonical v2 Run, or null (reported as 'run-dropped'). Accepts legacy
   * records (Czech type labels, 'time' strings, ISO dates with time, numeric ids) and v2 records.
   * Unknown per-run fields are kept (forward compatibility); legacy 'time'/'effortRecorded' go.
   */
  function normalizeRun(raw, ctx) {
    const warnings = ctx && ctx.warnings;
    const where = { list: (ctx && ctx.list) || 'runHistory', index: ctx && Number.isInteger(ctx.index) ? ctx.index : -1 };
    if (!isPlainObject(raw)) {
      const record = cloneJson(raw);
      warn(warnings, 'run-dropped', Object.assign({}, where, { id: null, reason: 'not-object', record: record === undefined ? null : record }));
      return null;
    }
    const drop = reason => {
      warn(warnings, 'run-dropped', Object.assign({}, where, { id: idHint(raw.id), reason, record: cloneJson(raw) }));
      return null;
    };
    const dateText = typeof raw.date === 'string' ? raw.date.trim() : '';
    const date = dateText.slice(0, 10);
    if (!isDateKey(date)) return drop('date-invalid');
    const distance = roundTo(toNumber(raw.distance), 3);
    if (!(distance > 0 && distance <= LIMITS.maxDistanceKm)) return drop('distance-invalid');
    let movingSeconds = durationFrom(raw.movingSeconds);
    if (movingSeconds === null) movingSeconds = clockDurationFrom(raw.time);
    if (movingSeconds === null) return drop('duration-invalid');

    const stravaId = stravaIdOf(raw);
    // Apple Health: source 'health' with the HKWorkout UUID as healthId and the id 'health-<uuid>'. A
    // manual or Strava run that absorbed its Health copy keeps its own source and gains the healthId.
    const healthId = healthIdOf(raw);
    const source = stravaId !== null || raw.source === 'strava' ? 'strava' : healthId !== null && raw.source === 'health' ? 'health' : 'manual';
    // 0.3.4 shared-chat import: source 'chatgpt', date + 'T12:00:00' (a made-up noon, not a start time).
    const fromChat = stravaId === null && (raw.source === 'chatgpt' || (typeof raw.id === 'string' && /^chatgpt-/.test(raw.id.trim())));
    const id = stravaId !== null ? 'strava-' + stravaId
      : source === 'health' ? 'health-' + healthId
      : cleanId(raw.id) || 'm-' + date.replace(/-/g, '') + '-' + Math.round(distance * 1000) + '-' + movingSeconds;
    const fieldInvalid = (field, value) => warn(warnings, 'run-field-invalid', Object.assign({}, where, { id, field, value: cloneJson(value) === undefined ? null : cloneJson(value) }));
    if ((filled(raw.healthId) && cleanHealthId(raw.healthId) === null) || (raw.source === 'health' && healthId === null)) fieldInvalid('healthId', raw.healthId);

    let startTime = null;
    if (filled(raw.startTime)) {
      startTime = normalizeClock(raw.startTime);
      if (startTime === null) fieldInvalid('startTime', raw.startTime);
    } else if (dateText.length >= 16 && (dateText[10] === 'T' || dateText[10] === ' ')) {
      const clock = /^\d{2}:\d{2}$/.test(dateText.slice(11, 16)) ? normalizeClock(dateText.slice(11, 16)) : null;
      // Legacy manual runs were stored as 'YYYY-MM-DDT00:00:00': midnight means "no time".
      if (clock !== null && !(source === 'manual' && clock === '00:00') && !(fromChat && clock === '12:00')) startTime = clock;
    }

    let type = 'run';
    if (filled(raw.type)) {
      const code = typeCode(raw.type);
      if (code !== null) type = code;
      else warn(warnings, 'run-type-unknown', Object.assign({}, where, { id, value: cloneJson(raw.type) === undefined ? null : cloneJson(raw.type) }));
    }

    let effort = null;
    if (filled(raw.effort)) {
      const n = toNumber(raw.effort);
      if (n >= 1 && n <= 10) effort = Math.round(n);
      else fieldInvalid('effort', raw.effort);
    }

    let note = '';
    if (typeof raw.note === 'string') {
      note = truncate(raw.note, LIMITS.maxNote);
      if (note !== raw.note) warn(warnings, 'run-note-truncated', Object.assign({}, where, { id, length: charLength(raw.note) }));
    } else if (typeof raw.note === 'number' && Number.isFinite(raw.note)) note = String(raw.note);
    else if (raw.note !== undefined && raw.note !== null) fieldInvalid('note', raw.note);

    const name = typeof raw.name === 'string' ? truncate(raw.name.trim(), LIMITS.maxRunName) : '';
    let averageHeartrate = null;
    if (filled(raw.averageHeartrate)) {
      const n = toNumber(raw.averageHeartrate);
      if (n > 0 && n <= 300) averageHeartrate = n; else fieldInvalid('averageHeartrate', raw.averageHeartrate);
    }
    let elevationGain = null;
    if (filled(raw.elevationGain)) {
      const n = toNumber(raw.elevationGain);
      if (n >= 0 && n <= 20000) elevationGain = n; else fieldInvalid('elevationGain', raw.elevationGain);
    }

    let stravaMovingSeconds = null;
    if (filled(raw.stravaMovingSeconds)) {
      stravaMovingSeconds = durationFrom(raw.stravaMovingSeconds);
      if (stravaMovingSeconds === null) fieldInvalid('stravaMovingSeconds', raw.stravaMovingSeconds);
    }
    let maxHeartrate = null;
    if (filled(raw.maxHeartrate)) {
      const n = toNumber(raw.maxHeartrate);
      if (n > 0 && n <= 300) maxHeartrate = n; else fieldInvalid('maxHeartrate', raw.maxHeartrate);
    }
    // The app that wrote the run into Apple Health ('Garmin Connect', 'Strava', 'Cvičení').
    let sourceName = '';
    if (typeof raw.sourceName === 'string') sourceName = truncate(cleanName(raw.sourceName), HEALTH.maxSourceName);
    else if (filled(raw.sourceName)) fieldInvalid('sourceName', raw.sourceName);

    const run = { id, source, date, startTime, type, distance, movingSeconds, effort, note };
    if (fromChat) run.importedFrom = 'chatgpt';
    if (name) run.name = name;
    if (stravaId !== null) run.stravaActivityId = stravaId;
    if (stravaMovingSeconds !== null) run.stravaMovingSeconds = stravaMovingSeconds;
    if (healthId !== null) run.healthId = healthId;
    if (source === 'strava' || source === 'health' || averageHeartrate !== null) run.averageHeartrate = averageHeartrate;
    if (maxHeartrate !== null) run.maxHeartrate = maxHeartrate;
    if (source === 'strava' || elevationGain !== null) run.elevationGain = elevationGain;
    if (sourceName) run.sourceName = sourceName;
    const hrCleared = hrFieldList(raw.hrCleared), hrOwn = hrFieldList(raw.hrOwn);
    if (hrCleared === undefined) fieldInvalid('hrCleared', raw.hrCleared);
    if (hrOwn === undefined) fieldInvalid('hrOwn', raw.hrOwn);
    const clearedNow = (hrCleared || []).filter(f => blank(run[f]));
    // Traces of Apple Health without a usable workout id: nobody knows where the heart rate came from.
    const unsure = healthId === null && HR_FIELDS.some(f => filled(run[f])) &&
      (raw.hrUnsure === true || raw.source === 'health' || filled(raw.healthId) || filled(raw.sourceName) || /^health-/.test(id));
    const ownNow = (healthId !== null || unsure) && source !== 'health' ? (hrOwn || []).filter(f => filled(run[f])) : [];
    if (clearedNow.length) run.hrCleared = clearedNow;
    if (ownNow.length) run.hrOwn = ownNow;
    if (unsure) run.hrUnsure = true;
    if (raw.separate === true) run.separate = true;
    // v3 feedback: a field present in the input is kept (a valid value or null); an absent one stays absent.
    for (const field of FEEDBACK_KEYS) {
      if (!hasOwn(raw, field) || raw[field] === undefined) continue;
      const value = feedbackValue(field, raw[field]);
      if (value === INVALID) { fieldInvalid(field, raw[field]); run[field] = null; } else run[field] = value;
    }
    return copyExtras(run, raw, RUN_KEYS.concat(LEGACY_RUN_KEYS));
  }

  /** Known HR field names of a stored list, in HR_FIELDS order; [] for nothing, undefined when malformed. */
  function hrFieldList(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? HR_FIELDS.filter(f => value.indexOf(f) >= 0) : undefined;
  }
  /** Where a run's HR value came from: 'own', 'health', 'unknown' (not recorded by 0.5) or null (no value). */
  function hrOrigin(run, field) {
    if (blank(run[field])) return null;
    if (run.source === 'health') return 'health';
    if ((!run.healthId && run.hrUnsure !== true) || (Array.isArray(run.hrOwn) && run.hrOwn.indexOf(field) >= 0)) return 'own';
    return Array.isArray(run.hrOwn) ? 'health' : 'unknown';
  }

  const INVALID = { invalid: true };
  /** A clean v3 feedback value, null for blank input, or INVALID. */
  function feedbackValue(field, value) {
    if (blank(value)) return null;
    if (field === 'feel') return FEELS.indexOf(value) >= 0 ? value : INVALID;
    if (field === 'completion') return COMPLETIONS.indexOf(value) >= 0 ? value : INVALID;
    if (field === 'course') return COURSES.indexOf(value) >= 0 ? value : INVALID;
    if (field === 'allOut') return typeof value === 'boolean' ? value : INVALID;
    if (field === 'planSessionId') return cleanSessionId(value) || INVALID;
    if (field === 'pain') return cleanPain(value) || INVALID;
    return INVALID;
  }
  /** 'plan-YYYY-MM-DD' (a valid date) or null. */
  function cleanSessionId(value) {
    if (typeof value !== 'string') return null;
    const m = SESSION_ID_RE.exec(value.trim());
    return m && isDateKey(m[1]) ? 'plan-' + m[1] : null;
  }
  /** { area, level } with a known area and level 0..10 (or null); null when invalid. */
  function cleanPain(value) {
    if (!isPlainObject(value) || PAIN_AREAS.indexOf(value.area) < 0) return null;
    if (blank(value.level)) return { area: value.area, level: null };
    const n = toNumber(value.level);
    return Number.isInteger(n) && n >= 0 && n <= 10 ? { area: value.area, level: n } : null;
  }

  function sameContent(a, b) {
    return a.date === b.date && a.distance === b.distance && a.movingSeconds === b.movingSeconds;
  }

  /** Normalizes a run list: drops invalid runs, removes repeated records, keeps ids unique, sorts. */
  function normalizeRunList(list, warnings, listName) {
    const name = listName || 'runHistory';
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field: name }); return []; }
    const items = [];
    list.forEach((raw, index) => {
      const run = normalizeRun(raw, { index, list: name, warnings });
      if (run) items.push({ run, index });
    });
    const reserved = new Set(items.map(e => e.run.id));
    const seen = new Map();
    const kept = [];
    for (const item of items) {
      const previous = seen.get(item.run.id);
      if (previous) {
        if ((previous.stravaActivityId && previous.stravaActivityId === item.run.stravaActivityId) ||
          (previous.healthId && previous.healthId === item.run.healthId) || sameContent(previous, item.run)) {
          warn(warnings, 'run-duplicate-dropped', { list: name, index: item.index, id: item.run.id, record: item.run });
          continue;
        }
        let n = 2, next;
        do { next = item.run.id + '-' + n++; } while (reserved.has(next));
        reserved.add(next);
        warn(warnings, 'run-id-changed', { list: name, index: item.index, from: item.run.id, to: next });
        item.run = Object.assign({}, item.run, { id: next });
      }
      seen.set(item.run.id, item.run);
      kept.push(item);
    }
    kept.sort((a, b) => compareRuns(a.run, b.run) || a.index - b.index);
    return kept.map(e => e.run);
  }

  function runFacts(run) {
    if (!isPlainObject(run)) return null;
    const date = typeof run.date === 'string' ? run.date.trim().slice(0, 10) : '';
    const distance = toNumber(run.distance);
    let seconds = durationFrom(run.movingSeconds);
    if (seconds === null) seconds = clockDurationFrom(run.time);
    if (!isDateKey(date) || !(distance > 0) || seconds === null) return null;
    const stravaId = stravaIdOf(run);
    const healthId = healthIdOf(run);
    const startTime = filled(run.startTime) ? normalizeClock(run.startTime) : null;
    return { date, distance, seconds, stravaId, healthId, startTime };
  }

  /**
   * True when a and b look like the same activity: same date, |delta km| < 0.15, |delta s| < 90,
   * not two different Strava activities, and start times (when both known) under 2 h apart.
   * Two different Apple Health workouts are one run only when both start times are known and at
   * most HEALTH.twinStartMinutes apart (two apps wrote the same run into Health).
   * Unlike VeyvoRuns.findDuplicate the sources may be equal (same run logged on two devices).
   */
  function isDuplicateRun(a, b) {
    const x = runFacts(a), y = runFacts(b);
    if (!x || !y || x.date !== y.date) return false;
    if (x.stravaId !== null && y.stravaId !== null && x.stravaId !== y.stravaId) return false;
    if (x.healthId !== null && y.healthId !== null && x.healthId !== y.healthId &&
      !(x.startTime && y.startTime && Math.abs(clockMinutes(x.startTime) - clockMinutes(y.startTime)) <= HEALTH.twinStartMinutes)) return false;
    if (!(roundTo(Math.abs(x.distance - y.distance), 6) < DUPLICATE.km)) return false;
    if (!(Math.abs(x.seconds - y.seconds) < DUPLICATE.seconds)) return false;
    if (x.startTime && y.startTime && Math.abs(clockMinutes(x.startTime) - clockMinutes(y.startTime)) >= DUPLICATE.startMinutes) return false;
    return true;
  }

  /**
   * One record from two copies of the same activity (inputs normalized). Manual + Strava: the
   * Strava copy gives id, activity id, name, heart rate, elevation and start time; the manual copy
   * gives date, type, distance, moving time, effort and note (owner decision 2026-11-27: the time
   * typed by hand is authoritative). Strava's own moving time is kept as stravaMovingSeconds.
   * Apple Health copy + a manual or Strava record: the record stays as it is (id, source, date, type,
   * distance, moving time, effort, note, name) and Health only fills its blanks (HEALTH_FILLS: start
   * time, heart rate, elevation, the writing app and the Health workout id).
   * Same source: existing wins and only fills its blanks from incoming.
   * A heart rate the runner emptied on the existing record (hrCleared) stays empty.
   */
  const HEALTH_FILLS = ['startTime', 'averageHeartrate', 'maxHeartrate', 'elevationGain', 'sourceName', 'healthId'];
  function combineRuns(existing, incoming) {
    const merged = combineFields(existing, incoming);
    const cleared = [], own = [];
    for (const f of HR_FIELDS) {
      const clearedHere = Array.isArray(existing.hrCleared) && existing.hrCleared.indexOf(f) >= 0;
      const clearedThere = Array.isArray(incoming.hrCleared) && incoming.hrCleared.indexOf(f) >= 0 && blank(existing[f]);
      if (clearedHere || clearedThere) {
        if (f === 'maxHeartrate') delete merged[f]; else if (f in merged) merged[f] = null;
        cleared.push(f);
      } else if (filled(merged[f])) {
        // the record whose value was taken; an equal value the other copy owns proves where it came from
        const origins = [existing, incoming].filter(r => r[f] === merged[f]).map(r => hrOrigin(r, f));
        if (origins.indexOf('own') >= 0) own.push(f);
      }
    }
    delete merged.hrCleared;
    delete merged.hrOwn;
    if (cleared.length) merged.hrCleared = cleared;
    if (own.length) merged.hrOwn = own;
    return normalizeRun(merged, { index: -1, warnings: null }) || existing;
  }
  function combineFields(existing, incoming) {
    if ((existing.source === 'health') !== (incoming.source === 'health')) {
      const record = existing.source === 'health' ? incoming : existing, health = existing.source === 'health' ? existing : incoming;
      const kept = Object.assign({}, health, record);
      for (const k of HEALTH_FILLS.concat(FEEDBACK_KEYS)) if (blank(record[k]) && filled(health[k])) kept[k] = health[k];
      kept.id = record.id;
      kept.source = record.source;
      return kept;
    }
    const merged = Object.assign({}, incoming, existing);
    const existingStrava = existing.source === 'strava', incomingStrava = incoming.source === 'strava';
    if (existingStrava !== incomingStrava) {
      const manual = existingStrava ? incoming : existing, strava = existingStrava ? existing : incoming;
      merged.id = strava.id;
      merged.source = 'strava';
      if (strava.stravaActivityId) merged.stravaActivityId = strava.stravaActivityId;
      merged.name = filled(strava.name) ? strava.name : manual.name;
      merged.averageHeartrate = filled(strava.averageHeartrate) ? strava.averageHeartrate : (filled(manual.averageHeartrate) ? manual.averageHeartrate : null);
      merged.elevationGain = filled(strava.elevationGain) ? strava.elevationGain : (filled(manual.elevationGain) ? manual.elevationGain : null);
      if (filled(strava.maxHeartrate)) merged.maxHeartrate = strava.maxHeartrate;
      else if (filled(manual.maxHeartrate)) merged.maxHeartrate = manual.maxHeartrate;
      else delete merged.maxHeartrate;
      merged.movingSeconds = manual.movingSeconds;
      merged.stravaMovingSeconds = filled(strava.stravaMovingSeconds) ? strava.stravaMovingSeconds : strava.movingSeconds;
      merged.startTime = strava.startTime || manual.startTime || null;
      merged.date = manual.date;
      merged.distance = manual.distance;
      merged.type = manual.type;
      merged.effort = filled(manual.effort) ? manual.effort : (filled(strava.effort) ? strava.effort : null);
      merged.note = manual.note || strava.note || '';
      // Feedback typed by the runner (feel, completion, pain, course, all-out, plan session) survives
      // the twin merge in either order: the manual copy's value when it has one, else Strava's.
      for (const k of FEEDBACK_KEYS) {
        if (filled(manual[k])) merged[k] = manual[k];
        else if (filled(strava[k])) merged[k] = strava[k];
      }
    } else {
      for (const k of ['startTime', 'effort', 'name', 'stravaMovingSeconds', 'averageHeartrate', 'elevationGain', 'maxHeartrate', 'sourceName', 'healthId'].concat(FEEDBACK_KEYS)) {
        if (blank(existing[k]) && filled(incoming[k])) merged[k] = incoming[k];
      }
      if (!existing.note && incoming.note) merged.note = incoming.note;
    }
    if (blank(merged.name)) delete merged.name;
    return merged;
  }

  /**
   * mergeRuns(existing, incoming) -> { runs, added, updated, unchanged, invalid, warnings, renamed }.
   * An incoming run matches an existing one by id, then by Strava activity id, then by Apple Health
   * workout id, then by the duplicate rule (closest existing run that is not matched yet). Matches
   * are combined (combineRuns), everything else is added. Neither input is mutated; runs are sorted.
   * renamed: { existing, incoming }: Maps old id -> id of the combined run, for the references other
   * data keeps (remapTraining).
   */
  function mergeRuns(existing, incoming) {
    const warnings = [];
    const runs = normalizeRunList(existing, warnings, 'existing');
    const before = warnings.length;
    const extra = normalizeRunList(incoming, warnings, 'incoming');
    const invalid = warnings.slice(before).filter(w => w.code === 'run-dropped').length;
    const baseCount = runs.length;
    const byId = new Map(), byStrava = new Map(), byHealth = new Map(), matched = new Set();
    runs.forEach((run, i) => {
      byId.set(run.id, i);
      if (run.stravaActivityId) byStrava.set(run.stravaActivityId, i);
      if (run.healthId) byHealth.set(run.healthId, i);
    });
    const renamed = { existing: new Map(), incoming: new Map() };
    let added = 0, updated = 0, unchanged = 0;
    for (const run of extra) {
      let at = byId.get(run.id);
      if (at === undefined && run.stravaActivityId) at = byStrava.get(run.stravaActivityId);
      if (at === undefined && run.healthId) at = byHealth.get(run.healthId);
      if (at === undefined) {
        let bestScore = Infinity;
        for (let i = 0; i < baseCount; i++) {
          if (matched.has(i) || !isDuplicateRun(runs[i], run)) continue;
          const score = Math.abs(runs[i].distance - run.distance) / DUPLICATE.km + Math.abs(runs[i].movingSeconds - run.movingSeconds) / DUPLICATE.seconds;
          if (score < bestScore) { bestScore = score; at = i; }
        }
      }
      if (at === undefined) {
        byId.set(run.id, runs.length);
        if (run.stravaActivityId) byStrava.set(run.stravaActivityId, runs.length);
        if (run.healthId) byHealth.set(run.healthId, runs.length);
        runs.push(run);
        added++;
        continue;
      }
      matched.add(at);
      const current = runs[at];
      const merged = keepPain(combineRuns(current, run), current, run);
      if (run.id !== merged.id) renamed.incoming.set(run.id, merged.id);
      if (current.id !== merged.id) {
        for (const [from, to] of renamed.existing) if (to === current.id) renamed.existing.set(from, merged.id);
        for (const [from, to] of renamed.incoming) if (to === current.id) renamed.incoming.set(from, merged.id);
        if (at < baseCount) renamed.existing.set(current.id, merged.id);
        else renamed.incoming.set(current.id, merged.id);
      }
      if (deepEqual(current, merged)) { unchanged++; continue; }
      if (merged.id !== current.id) { byId.delete(current.id); byId.set(merged.id, at); }
      if (merged.stravaActivityId) byStrava.set(merged.stravaActivityId, at);
      if (merged.healthId) byHealth.set(merged.healthId, at);
      runs[at] = merged;
      updated++;
    }
    return { runs: sortRuns(runs), added, updated, unchanged, invalid, warnings, renamed };
  }

  /**
   * remapTraining(training, renames) -> the training subtree with the run ids of `renames` (a Map old id
   * -> new id) replaced: accepted fitness (runIds), predictions (result.runId, anchor.runIds) and the
   * declined proposals keyed by a run ('anchor:<runId>', 'initial:<runId>', 'testRun:<runId>'). The same object when nothing
   * refers to a renamed run.
   */
  function remapTraining(training, renames) {
    if (!isPlainObject(training) || !renames || !renames.size) return training;
    let changed = false;
    const one = id => { if (!renames.has(id)) return id; changed = true; return renames.get(id); };
    const ids = list => list.map(one).filter((id, i, all) => all.indexOf(id) === i);
    const listOf = key => (Array.isArray(training[key]) ? training[key] : []);
    const fitness = listOf('fitness').map(e => (Array.isArray(e.runIds) && e.runIds.some(id => renames.has(id)) ? Object.assign({}, e, { runIds: ids(e.runIds) }) : e));
    const predictions = listOf('predictions').map(e => {
      const out = Object.assign({}, e);
      if (isPlainObject(e.result) && renames.has(e.result.runId)) out.result = Object.assign({}, e.result, { runId: one(e.result.runId) });
      if (isPlainObject(e.anchor) && Array.isArray(e.anchor.runIds) && e.anchor.runIds.some(id => renames.has(id))) out.anchor = Object.assign({}, e.anchor, { runIds: ids(e.anchor.runIds) });
      return out.result !== e.result || out.anchor !== e.anchor ? out : e;
    });
    const dismissed = listOf('dismissed').map(e => {
      const m = /^(anchor|initial|testRun):(.+)$/.exec(e.key);
      return m && renames.has(m[2]) ? Object.assign({}, e, { key: m[1] + ':' + one(m[2]) }) : e;
    });
    // 0.9.2: the runs a plan lift came from (planner rebaseFromRuns) follow their twin; a lost id would read as a deleted run
    // (also `watch`, the off-plan runs a kept lift rests on)
    let plan = training.plan;
    for (const key of ['runs', 'watch']) {
      const from = isPlainObject(plan) && isPlainObject(plan.rebasedFrom) && Array.isArray(plan.rebasedFrom[key]) ? plan.rebasedFrom[key] : null;
      if (!from || !from.some(x => isPlainObject(x) && renames.has(x.id))) continue;
      const list = [];
      for (const x of from) {
        if (!isPlainObject(x)) continue;
        const y = renames.has(x.id) ? Object.assign({}, x, { id: one(x.id) }) : x;
        const i = list.findIndex(r => r.id === y.id);
        if (i < 0) list.push(y);
        else if ((Number(y.km) || 0) > (Number(list[i].km) || 0)) list[i] = y;
      }
      plan = Object.assign({}, plan, { rebasedFrom: Object.assign({}, plan.rebasedFrom, { [key]: list }) });
    }
    return changed ? Object.assign({}, training, { fitness, predictions, dismissed: dedupeLast(dismissed, e => e.key) }, plan !== training.plan ? { plan } : {}) : training;
  }

  /**
   * Legacy migration only: a manual run and a Strava run that are the same activity (isDuplicateRun)
   * become one record via combineRuns (Strava id, name, HR, elevation and start time; manual date,
   * type, distance, moving time, effort and note; Strava's time kept as stravaMovingSeconds). 0.3.x deduplicated only when Strava synced after
   * the manual entry, with |delta s| < 60 and dates read through new Date() (a late-evening Strava run
   * with its fake 'Z' landed on the next day), so such twins exist in real data and would count twice
   * in every total. Each Strava run takes the closest unmatched manual twin; two manual runs or two
   * Strava runs are never merged here. Every merge is reported ('run-twins-merged', both originals).
   */
  function mergeLegacyTwins(runs, warnings) {
    const manual = [], strava = [];
    runs.forEach((run, i) => (run.source === 'strava' ? strava : manual).push(i));
    if (!manual.length || !strava.length) return runs;
    const used = new Set(), merged = new Map();
    for (const si of strava) {
      let best = -1, bestScore = Infinity;
      for (const mi of manual) {
        if (used.has(mi) || !isDuplicateRun(runs[mi], runs[si])) continue;
        const score = Math.abs(runs[mi].distance - runs[si].distance) / DUPLICATE.km + Math.abs(runs[mi].movingSeconds - runs[si].movingSeconds) / DUPLICATE.seconds;
        if (score < bestScore) { bestScore = score; best = mi; }
      }
      if (best < 0) continue;
      used.add(best);
      const run = combineRuns(runs[best], runs[si]);
      merged.set(si, run);
      warn(warnings, 'run-twins-merged', { id: run.id, manualId: runs[best].id, stravaId: runs[si].id, manual: runs[best], strava: runs[si] });
    }
    if (!used.size) return runs;
    return sortRuns(runs.map((run, i) => merged.get(i) || run).filter((run, i) => !used.has(i)));
  }

  /** Strava activity ids present in runHistory (replaces the legacy stravaActivityIds list). */
  function stravaActivityIds(state) {
    const runs = isPlainObject(state) && Array.isArray(state.runHistory) ? state.runHistory : [];
    const ids = [];
    for (const run of runs) {
      if (!isPlainObject(run)) continue;
      const id = stravaIdOf(run);
      if (id !== null && ids.indexOf(id) < 0) ids.push(id);
    }
    return ids;
  }

  // ---------------------------------------------------------------- recovery, milestones

  function normalizeRecovery(raw, index, warnings) {
    if (!isPlainObject(raw)) {
      const record = cloneJson(raw);
      warn(warnings, 'recovery-dropped', { index, reason: 'not-object', record: record === undefined ? null : record });
      return null;
    }
    const date = typeof raw.date === 'string' ? raw.date.trim().slice(0, 10) : '';
    if (!isDateKey(date)) { warn(warnings, 'recovery-dropped', { index, reason: 'date-invalid', record: cloneJson(raw) }); return null; }
    const metric = (field, min, max, digits) => {
      const value = raw[field];
      if (blank(value)) return null;
      const n = toNumber(value);
      if (n >= min && n <= max) return roundTo(n, digits);
      warn(warnings, 'recovery-field-invalid', { index, date, field, value: cloneJson(value) === undefined ? null : cloneJson(value) });
      return null;
    };
    const sleepHours = metric('sleepHours', 0, LIMITS.maxSleepHours, 2);
    const fatigue = metric('fatigue', 1, 10, 0);
    const soreness = metric('soreness', 0, 10, 0);
    // v3 readiness check-in (docs/plan-engine.md §7.1): subjective recovery 1..5, ill / pain, morning HR.
    const readiness = metric('readiness', 1, 5, 0);
    const restingHr = metric('restingHr', 30, 120, 0);
    const flag = field => {
      const value = raw[field];
      if (value === undefined || value === null || value === '') return null;
      if (typeof value === 'boolean') return value;
      warn(warnings, 'recovery-field-invalid', { index, date, field, value: cloneJson(value) === undefined ? null : cloneJson(value) });
      return null;
    };
    const ill = flag('ill');
    const pain = flag('pain');
    let note = typeof raw.note === 'string' ? truncate(raw.note, LIMITS.maxNote) : '';
    if (typeof raw.note === 'string' && note !== raw.note) warn(warnings, 'recovery-note-truncated', { index, date });
    if (sleepHours === null && fatigue === null && soreness === null && readiness === null && restingHr === null &&
      ill === null && pain === null && !note.trim()) {
      warn(warnings, 'recovery-dropped', { index, reason: 'empty', record: cloneJson(raw) });
      return null;
    }
    return copyExtras({ date, sleepHours, fatigue, soreness, note, readiness, ill, pain, restingHr }, raw, RECOVERY_KEYS);
  }

  /** One log per date (the later entry wins), sorted by date. */
  function normalizeRecoveryList(list, warnings) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field: 'recoveryLogs' }); return []; }
    const byDate = new Map();
    list.forEach((raw, index) => {
      const log = normalizeRecovery(raw, index, warnings);
      if (!log) return;
      if (byDate.has(log.date)) warn(warnings, 'recovery-duplicate-date', { index, date: log.date, replaced: byDate.get(log.date) });
      byDate.set(log.date, log);
    });
    return Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  function normalizeMilestones(list, warnings) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field: 'legacyMilestones' }); return []; }
    const out = [];
    list.forEach((raw, index) => {
      const date = isPlainObject(raw) && typeof raw.date === 'string' ? raw.date.trim().slice(0, 10) : '';
      const label = isPlainObject(raw) && typeof raw.label === 'string' ? truncate(raw.label.trim(), LIMITS.maxLabel) : '';
      if (!isDateKey(date) || !label) {
        const record = cloneJson(raw);
        warn(warnings, 'milestone-dropped', { index, reason: isDateKey(date) ? 'label-invalid' : 'date-invalid', record: record === undefined ? null : record });
        return;
      }
      out.push({ date, label });
    });
    return out;
  }

  // ---------------------------------------------------------------- ignored Strava / Health ids, planned sessions, export log

  /**
   * Deduplicated ids from a list (newest `max` kept); invalid entries reported. `field` names the
   * list in the warnings of every list but ignoredStravaIds (whose warnings predate the Health list).
   */
  function normalizeIdList(list, warnings, field, clean, max) {
    const tag = field === 'ignoredStravaIds' ? {} : { field };
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field }); return []; }
    // Linear time (a crafted backup can hold huge lists): a Set for the dedupe, and only the newest
    // 2 * max entries of an oversized list are looked at.
    const start = Math.max(0, list.length - max * 2);
    if (start > 0) warn(warnings, 'ignored-ids-truncated', Object.assign({ count: start }, tag));
    const seen = new Set();
    const out = [];
    for (let index = start; index < list.length; index++) {
      const item = list[index];
      const id = clean(item);
      if (id === null) { warn(warnings, 'ignored-id-dropped', Object.assign({ index, value: cloneJson(item) === undefined ? null : cloneJson(item) }, tag)); continue; }
      if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
    return out.length > max ? out.slice(out.length - max) : out;
  }

  /** Deduplicated Strava activity ids the runner deleted; invalid entries reported. */
  function normalizeIgnoredIds(list, warnings) {
    return normalizeIdList(list, warnings, 'ignoredStravaIds', cleanStravaId, MAX_IGNORED_STRAVA);
  }

  /** Deduplicated Apple Health workout ids (upper-case UUIDs) the runner deleted; invalid entries reported. */
  function normalizeIgnoredHealthIds(list, warnings) {
    return normalizeIdList(list, warnings, 'ignoredHealthIds', cleanHealthId, HEALTH.maxIgnored);
  }

  function cleanTemplateId(value) {
    return typeof value === 'string' && TEMPLATE_ID.test(value.trim()) ? value.trim() : null;
  }

  /** One planned library session per date (the later entry wins), sorted by date. */
  function normalizePlanned(list, warnings) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field: 'plannedWorkouts' }); return []; }
    const byDate = new Map();
    list.forEach((raw, index) => {
      const date = isPlainObject(raw) && typeof raw.date === 'string' ? raw.date.trim().slice(0, 10) : '';
      const templateId = isPlainObject(raw) ? cleanTemplateId(raw.templateId) : null;
      if (!isDateKey(date) || templateId === null) {
        const record = cloneJson(raw);
        warn(warnings, 'planned-dropped', { index, reason: isDateKey(date) ? 'template-invalid' : 'date-invalid', record: record === undefined ? null : record });
        return;
      }
      if (byDate.has(date)) warn(warnings, 'planned-duplicate-date', { index, date, replaced: byDate.get(date) });
      byDate.set(date, copyExtras({ date, templateId }, raw, PLANNED_KEYS));
    });
    return Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }

  function exportEntry(raw) {
    if (!isPlainObject(raw)) return null;
    const at = isoOrNull(raw.at);
    const workoutId = textOrNull(raw.workoutId, 100);
    const format = typeof raw.format === 'string' && EXPORT_FORMAT.test(raw.format.trim()) ? raw.format.trim() : null;
    return at && workoutId && format ? { at, workoutId, format } : null;
  }

  /** Valid export records, oldest first, at most EXPORT_LOG_MAX (the newest are kept). */
  function normalizeExportLog(list, warnings) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) { warn(warnings, 'list-invalid', { field: 'exportLog' }); return []; }
    const out = [];
    list.forEach((raw, index) => {
      const entry = exportEntry(raw);
      if (entry) out.push(entry);
      else {
        const record = cloneJson(raw);
        warn(warnings, 'export-log-dropped', { index, record: record === undefined ? null : record });
      }
    });
    return out.length > EXPORT_LOG_MAX ? out.slice(out.length - EXPORT_LOG_MAX) : out;
  }

  // ---------------------------------------------------------------- profile and settings

  function daysFrom(value) {
    if (!Array.isArray(value)) return null;
    const days = [];
    for (const item of value) {
      const n = typeof item === 'number' ? item : toNumber(item);
      if (!Number.isInteger(n) || n < 0 || n > 6) return null;
      if (days.indexOf(n) < 0) days.push(n);
    }
    return days.length >= 1 && days.length <= 7 ? days.sort((a, b) => a - b) : null;
  }

  function targetFrom(value) {
    const seconds = typeof value === 'string' && value.indexOf(':') >= 0 ? parseClockDuration(value) : toNumber(value);
    if (seconds === null || !Number.isFinite(seconds)) return null;
    const rounded = Math.round(seconds);
    return rounded >= LIMITS.minTargetSeconds && rounded <= LIMITS.maxTargetSeconds ? rounded : null;
  }

  function normalizeProfile(raw, warnings, hasData) {
    const p = isPlainObject(raw) ? raw : {};
    if (raw !== undefined && raw !== null && !isPlainObject(raw)) warn(warnings, 'profile-field-invalid', { field: 'profile', value: cloneJson(raw) === undefined ? null : cloneJson(raw) });
    const invalid = field => warn(warnings, 'profile-field-invalid', { field, value: cloneJson(p[field]) === undefined ? null : cloneJson(p[field]) });

    let name = '';
    if (typeof p.name === 'string') {
      name = truncate(cleanName(p.name), LIMITS.maxProfileName);
      if (name !== p.name.trim()) warn(warnings, 'profile-name-changed', { from: p.name, to: name });
    } else if (p.name !== undefined && p.name !== null) invalid('name');

    let goalDistanceKm = DEFAULT_GOAL_KM;
    if (p.goalDistanceKm !== undefined) {
      const n = toNumber(p.goalDistanceKm);
      if (n >= LIMITS.minGoalKm && n <= LIMITS.maxGoalKm) goalDistanceKm = roundTo(n, 3); else invalid('goalDistanceKm');
    }

    let targetSeconds;
    if (p.targetSeconds === undefined) targetSeconds = goalDistanceKm === DEFAULT_GOAL_KM ? DEFAULT_TARGET_SECONDS : null;
    else if (p.targetSeconds === null || p.targetSeconds === '') targetSeconds = null;
    else {
      targetSeconds = targetFrom(p.targetSeconds);
      if (targetSeconds === null) invalid('targetSeconds');
    }

    let days = DEFAULT_DAYS.slice();
    if (p.days !== undefined) {
      const parsed = daysFrom(p.days);
      if (parsed) days = parsed; else invalid('days');
    }

    const onboarded = typeof p.onboarded === 'boolean' ? p.onboarded : !!hasData;

    // v3 goal fields: a v2 profile is a race goal without a date; birthYear only feeds the Tanaka
    // HRmax fallback. Migration accepts any birth year 1900..2100 (setProfile checks it against today).
    let goalType = 'race';
    if (!blank(p.goalType)) {
      if (GOAL_TYPES.indexOf(p.goalType) >= 0) goalType = p.goalType; else invalid('goalType');
    }
    let raceDate = null;
    if (!blank(p.raceDate)) {
      if (isDateKey(p.raceDate)) raceDate = p.raceDate; else invalid('raceDate');
    }
    if (goalType === 'fitness' && raceDate !== null) { invalid('raceDate'); raceDate = null; }
    let birthYear = null;
    if (!blank(p.birthYear)) {
      const n = toNumber(p.birthYear);
      if (Number.isInteger(n) && n >= 1900 && n <= 2100) birthYear = n; else invalid('birthYear');
    }
    return { name, goalDistanceKm, targetSeconds, days, onboarded, goalType, raceDate, birthYear };
  }

  function normalizeStrava(raw) {
    const s = isPlainObject(raw.strava) ? raw.strava : null;
    if (s) return { connected: s.connected === true, lastSync: isoOrNull(s.lastSync), lastError: textOrNull(s.lastError, 500) };
    return { connected: raw.stravaConnected === true, lastSync: isoOrNull(raw.stravaLastSync), lastError: null };
  }

  function normalizeIntervals(raw) {
    const i = isPlainObject(raw) ? raw : {};
    return { enabled: i.enabled === true, lastPush: isoOrNull(i.lastPush), lastError: textOrNull(i.lastError, 500) };
  }

  /**
   * Apple Health import (iOS): enabled once the runner imported (the app then imports new runs on
   * start and when it comes back to the foreground), lastImport = when the last import finished.
   */
  function normalizeHealth(raw) {
    const hh = isPlainObject(raw) ? raw : {};
    return { enabled: hh.enabled === true, lastImport: isoOrNull(hh.lastImport), lastError: textOrNull(hh.lastError, 500) };
  }

  /** ui keeps lastSeenVersion plus any other primitive per-device preferences. */
  function normalizeUi(raw) {
    const u = isPlainObject(raw) ? raw : {};
    const ui = { lastSeenVersion: textOrNull(u.lastSeenVersion, 40) };
    for (const k of Object.keys(u)) {
      if (!safeKey(k) || k === 'lastSeenVersion') continue;
      const v = u[k];
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) ui[k] = v;
    }
    return ui;
  }

  // ---------------------------------------------------------------- training (v3 plan engine)

  const DAY_MS = 86400000;
  const dateMs = key => Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
  const addDaysKey = (key, n) => new Date(dateMs(key) + n * DAY_MS).toISOString().slice(0, 10);
  const weekdayOf = key => (new Date(dateMs(key)).getUTCDay() + 6) % 7; // 0 = Monday ... 6 = Sunday
  const isMonday = key => isDateKey(key) && weekdayOf(key) === 0;
  /** A finite number in [lo, hi] (numbers only, no strings), else undefined. */
  function numIn(value, lo, hi) {
    return typeof value === 'number' && Number.isFinite(value) && value >= lo && value <= hi ? value : undefined;
  }
  const nullOr = (value, check) => (value === null || value === undefined ? null : check(value));
  const shortText = (value, max) => (typeof value === 'string' && value.trim() && value.length <= max ? value : undefined);
  function capNewest(list, max, warnings, name) {
    if (list.length <= max) return list;
    warn(warnings, 'training-list-truncated', { list: name, count: list.length - max });
    return list.slice(list.length - max);
  }

  /** Plan goal { type, meters, raceDate, targetSeconds } or null when its shape is invalid. */
  function normalizePlanGoal(raw) {
    if (!isPlainObject(raw) || GOAL_TYPES.indexOf(raw.type) < 0) return null;
    const meters = nullOr(raw.meters, v => numIn(v, 100, 300000));
    const raceDate = nullOr(raw.raceDate, v => (isDateKey(v) ? v : undefined));
    const targetSeconds = nullOr(raw.targetSeconds, v => (Number.isInteger(v) && v >= LIMITS.minTargetSeconds && v <= LIMITS.maxTargetSeconds ? v : undefined));
    if (meters === undefined || raceDate === undefined || targetSeconds === undefined) return null;
    return copyExtras({ type: raw.type, meters, raceDate, targetSeconds }, raw, ['type', 'meters', 'raceDate', 'targetSeconds']);
  }

  function normalizePlanInputs(raw) {
    if (!isPlainObject(raw)) return null;
    const days = daysFrom(raw.days);
    return copyExtras({
      level: LEVELS.indexOf(raw.level) >= 0 ? raw.level : null,
      weeklyKm: numIn(raw.weeklyKm, 0, 300) === undefined ? null : raw.weeklyKm,
      longestKm: numIn(raw.longestKm, 0, 100) === undefined ? null : raw.longestKm,
      days: days || [],
      weeklyHours: WEEKLY_HOURS.indexOf(raw.weeklyHours) >= 0 ? raw.weeklyHours : null,
      singles: raw.singles === true
    }, raw, ['level', 'weeklyKm', 'longestKm', 'days', 'weeklyHours', 'singles']);
  }

  /**
   * One stored plan skeleton -> { plan, reason }. plan is null (reason names the first problem) when
   * the shape is invalid: id, createdAt, rulesVersion, status, goal, inputs, test, or the weeks
   * (1..60 consecutive Mondays starting at startDate, known phase and kind, km values or null).
   * Unknown extra fields are kept (forward compatibility), like on runs.
   */
  function normalizePlanRecord(raw) {
    const bad = reason => ({ plan: null, reason });
    if (!isPlainObject(raw)) return bad('not-object');
    const id = shortText(raw.id, 80);
    if (id === undefined) return bad('id');
    if (!isDateKey(raw.createdAt)) return bad('createdAt');
    if (!Number.isInteger(raw.rulesVersion) || raw.rulesVersion < 1) return bad('rulesVersion');
    const status = raw.status === undefined ? 'active' : raw.status;
    if (PLAN_STATUSES.indexOf(status) < 0) return bad('status');
    const goal = normalizePlanGoal(raw.goal);
    if (!goal) return bad('goal');
    // the planner cannot lay out a race without a distance, or one shorter than any goal (profile: 1 km)
    if (goal.type === 'race' && !(goal.meters >= LIMITS.minGoalKm * 1000)) return bad('goal-meters');
    const inputs = normalizePlanInputs(raw.inputs);
    if (!inputs) return bad('inputs');
    let test = null;
    if (raw.test !== null && raw.test !== undefined) {
      const sessionId = isPlainObject(raw.test) ? cleanSessionId(raw.test.sessionId) : null;
      if (!sessionId || TEST_KINDS.indexOf(raw.test.kind) < 0) return bad('test');
      test = copyExtras({ kind: raw.test.kind, sessionId }, raw.test, ['kind', 'sessionId']);
    }
    if (!isMonday(raw.startDate)) return bad('startDate');
    if (!Array.isArray(raw.weeks) || raw.weeks.length < 1 || raw.weeks.length > TRAINING_LIMITS.weeks) return bad('weeks');
    const weeks = [];
    for (let i = 0; i < raw.weeks.length; i++) {
      const w = raw.weeks[i];
      if (!isPlainObject(w) || w.start !== addDaysKey(raw.startDate, 7 * i)) return bad('week-start');
      if (PHASES.indexOf(w.phase) < 0) return bad('week-phase');
      if (WEEK_KINDS.indexOf(w.kind) < 0) return bad('week-kind');
      const plannedKm = nullOr(w.plannedKm, v => numIn(v, 0, LIMITS.maxDistanceKm));
      const plannedLongKm = nullOr(w.plannedLongKm, v => numIn(v, 0, 100));
      if (plannedKm === undefined || plannedLongKm === undefined) return bad('week-km');
      if (w.tuneUp !== undefined && w.tuneUp !== true && w.tuneUp !== false) return bad('week-tuneUp');
      const week = { start: w.start, phase: w.phase, kind: w.kind, plannedKm, plannedLongKm };
      if (w.tuneUp === true) week.tuneUp = true;
      weeks.push(copyExtras(week, w, ['start', 'phase', 'kind', 'plannedKm', 'plannedLongKm', 'tuneUp']));
    }
    const plan = { id, createdAt: raw.createdAt, rulesVersion: raw.rulesVersion, status, goal, startDate: raw.startDate, inputs, test, weeks };
    return { plan: copyExtras(plan, raw, Object.keys(plan)), reason: null };
  }

  function normalizeIntake(raw, warnings) {
    const out = DEFAULT_TRAINING().intake;
    if (raw === undefined || raw === null) return out;
    if (!isPlainObject(raw)) { warn(warnings, 'training-field-invalid', { field: 'intake', value: cloneJson(raw) === undefined ? null : cloneJson(raw) }); return out; }
    const take = (field, check) => {
      const value = raw[field];
      if (value === undefined || value === null) return;
      const clean = check(value);
      if (clean === undefined) warn(warnings, 'training-field-invalid', { field: 'intake.' + field, value: cloneJson(value) === undefined ? null : cloneJson(value) });
      else out[field] = clean;
    };
    take('level', v => (LEVELS.indexOf(v) >= 0 ? v : undefined));
    take('weeklyKm', v => numIn(v, 0, 300));
    take('longestKm', v => numIn(v, 0, 100));
    take('weeklyHours', v => (WEEKLY_HOURS.indexOf(v) >= 0 ? v : undefined));
    take('injury', v => (typeof v === 'boolean' ? v : undefined));
    take('at', v => (isDateKey(v) ? v : undefined));
    // optional: the day weeklyKm / longestKm was true when that is not `at` (intakeDate)
    for (const field of ['weeklyKm', 'longestKm']) {
      take(field + 'At', v => (isDateKey(v) ? v : undefined));
      if (out[field] === null || out[field + 'At'] === out.at) delete out[field + 'At'];
    }
    // optional: the "singles" switch, kept for the next plan (only true in the 5-8.5 h family)
    take('singles', v => (typeof v === 'boolean' ? v : undefined));
    if (hasOwn(out, 'singles')) out.singles = out.singles && out.weeklyHours === '5to8';
    return out;
  }

  /** { version, at, answers: [bool x 7], cleared } or null. cleared always follows the answers. */
  function normalizeScreening(raw) {
    if (!isPlainObject(raw) || !Number.isInteger(raw.version) || raw.version < 1 || !isDateKey(raw.at)) return null;
    if (!Array.isArray(raw.answers) || raw.answers.length !== SCREENING.questions || !raw.answers.every(a => typeof a === 'boolean')) return null;
    return { version: raw.version, at: raw.at, answers: raw.answers.slice(), cleared: raw.answers.every(a => a === false) };
  }

  function normalizeSafety(raw, warnings) {
    const out = DEFAULT_TRAINING().safety;
    if (raw === undefined || raw === null) return out;
    if (!isPlainObject(raw)) { warn(warnings, 'training-field-invalid', { field: 'safety', value: cloneJson(raw) === undefined ? null : cloneJson(raw) }); return out; }
    if (raw.screening !== undefined && raw.screening !== null) {
      out.screening = normalizeScreening(raw.screening);
      if (!out.screening) warn(warnings, 'screening-dropped', { record: cloneJson(raw.screening) === undefined ? null : cloneJson(raw.screening) });
      else if (raw.screening.cleared !== out.screening.cleared) warn(warnings, 'training-field-invalid', { field: 'safety.screening.cleared', value: cloneJson(raw.screening.cleared) === undefined ? null : cloneJson(raw.screening.cleared) });
    }
    // optional: the runner confirmed "the pain is gone" / "a doctor cleared me" on that day
    for (const field of ['painClearedAt', 'doctorConfirmedAt']) {
      if (raw[field] === undefined || raw[field] === null) continue;
      if (isDateKey(raw[field])) out[field] = raw[field];
      else warn(warnings, 'training-field-invalid', { field: 'safety.' + field, value: cloneJson(raw[field]) === undefined ? null : cloneJson(raw[field]) });
    }
    if (raw.firstMarathonAdvice !== undefined && raw.firstMarathonAdvice !== null) {
      if (isDateKey(raw.firstMarathonAdvice)) out.firstMarathonAdvice = raw.firstMarathonAdvice;
      else warn(warnings, 'training-field-invalid', { field: 'safety.firstMarathonAdvice', value: cloneJson(raw.firstMarathonAdvice) === undefined ? null : cloneJson(raw.firstMarathonAdvice) });
    }
    return out;
  }

  function normalizeHistoryEntry(raw) {
    if (!isPlainObject(raw)) return null;
    const id = shortText(raw.id, 80);
    const goal = normalizePlanGoal(raw.goal);
    const endDate = nullOr(raw.endDate, v => (isDateKey(v) ? v : undefined));
    if (id === undefined || !goal || !isDateKey(raw.startDate) || endDate === undefined || HISTORY_STATUSES.indexOf(raw.status) < 0) return null;
    const entry = { id, goal, startDate: raw.startDate, endDate, status: raw.status };
    if (isPlainObject(raw.test) && TEST_KINDS.indexOf(raw.test.kind) >= 0 && cleanSessionId(raw.test.sessionId)) {
      entry.test = { kind: raw.test.kind, sessionId: cleanSessionId(raw.test.sessionId) };
    }
    return copyExtras(entry, raw, ['id', 'goal', 'startDate', 'endDate', 'status', 'test']);
  }

  function normalizeFitnessEntry(raw) {
    if (!isPlainObject(raw) || !isDateKey(raw.at) || FITNESS_SOURCES.indexOf(raw.source) < 0) return null;
    const score = numIn(raw.score, 1, 100);
    const fromScore = nullOr(raw.fromScore, v => numIn(v, 0, 100));
    if (score === undefined || fromScore === undefined) return null;
    if (raw.runIds !== undefined && !Array.isArray(raw.runIds)) return null;
    const runIds = (raw.runIds || []).filter(id => typeof id === 'string' && id.length <= 120);
    const entry = { at: raw.at, score: roundTo(score, 2), source: raw.source, runIds, fromScore: fromScore === null ? null : roundTo(fromScore, 2) };
    // optional: the basis the paces of this score were confirmed with (docs/plan-engine.md §14.6)
    const fromMeters = numIn(raw.fromMeters, 100, 300000), weeklyKm = numIn(raw.weeklyKm, 0, 300);
    if (fromMeters !== undefined) entry.fromMeters = fromMeters;
    if (weeklyKm !== undefined) entry.weeklyKm = weeklyKm;
    return entry;
  }

  function normalizeDismissed(raw) {
    if (!isPlainObject(raw) || !isDateKey(raw.at)) return null;
    const key = shortText(raw.key, 200);
    return key === undefined ? null : { key, at: raw.at };
  }

  function normalizeOverride(raw) {
    if (!isPlainObject(raw) || !isDateKey(raw.date) || OVERRIDE_KINDS.indexOf(raw.kind) < 0 || !isDateKey(raw.at)) return null;
    const out = { date: raw.date, kind: raw.kind };
    if (raw.kind === 'move') {
      if (!isDateKey(raw.to) || raw.to === raw.date) return null;
      out.to = raw.to;
    } else if (raw.to !== undefined && raw.to !== null) {
      if (!isDateKey(raw.to)) return null;
      out.to = raw.to;
    }
    out.at = raw.at;
    if (raw.reason !== undefined && raw.reason !== null) {
      if (typeof raw.reason !== 'string' || !CODE_RE.test(raw.reason)) return null;
      out.reason = raw.reason;
    }
    return out;
  }

  const finitePair = v => Array.isArray(v) && v.length === 2 && v.every(x => typeof x === 'number' && Number.isFinite(x));
  /** Prediction result { runId, seconds, residual, course, allOut } or undefined when invalid. */
  function normalizePredictionResult(raw) {
    if (!isPlainObject(raw)) return undefined;
    const runId = shortText(raw.runId, 120);
    const seconds = numIn(raw.seconds, 1, LIMITS.maxSeconds);
    const residual = numIn(raw.residual, -5, 5);
    const course = nullOr(raw.course, v => (COURSES.indexOf(v) >= 0 ? v : undefined));
    const allOut = nullOr(raw.allOut, v => (typeof v === 'boolean' ? v : undefined));
    if (runId === undefined || seconds === undefined || residual === undefined || course === undefined || allOut === undefined) return undefined;
    return copyExtras({ runId, seconds, residual, course, allOut }, raw, ['runId', 'seconds', 'residual', 'course', 'allOut']);
  }

  /**
   * A frozen prediction (PredictionLogEntry, docs/plan-engine.md §7.1) or null. The fields the store
   * relies on are checked (id, raceDate, meters, frozenAt, seconds, p50, p80, late, result); the
   * model's own record (anchor, flags, shadow, personalBias, ...) is kept as written.
   */
  function normalizePrediction(raw) {
    if (!isPlainObject(raw)) return null;
    const id = shortText(raw.id, 80);
    const meters = numIn(raw.meters, 100, 300000);
    const seconds = numIn(raw.seconds, 1, LIMITS.maxSeconds);
    if (id === undefined || !isDateKey(raw.raceDate) || meters === undefined || !isDateKey(raw.frozenAt) || seconds === undefined) return null;
    if (!finitePair(raw.p50) || !finitePair(raw.p80)) return null;
    if (raw.late !== undefined && typeof raw.late !== 'boolean') return null;
    let result = null;
    if (raw.result !== undefined && raw.result !== null) {
      result = normalizePredictionResult(raw.result);
      if (result === undefined) return null;
    }
    const entry = cloneJson(raw);
    entry.late = raw.late === true;
    entry.result = result;
    return entry;
  }

  /** One list of the training subtree: entries normalized (invalid ones reported), newest `max` kept. */
  function trainingList(raw, name, clean, warnings) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) { warn(warnings, 'list-invalid', { field: 'training.' + name }); return []; }
    const out = [];
    raw.forEach((item, index) => {
      const entry = clean(item);
      if (entry) out.push(entry);
      else warn(warnings, 'training-entry-dropped', { list: name, index, record: cloneJson(item) === undefined ? null : cloneJson(item) });
    });
    return out;
  }
  /** Later entries with the same key replace earlier ones (and move to the end). */
  function dedupeLast(list, keyOf) {
    const map = new Map();
    for (const item of list) { const k = keyOf(item); map.delete(k); map.set(k, item); }
    return Array.from(map.values());
  }

  /**
   * The v3 `training` subtree from any stored value. Never throws; every list is shape-checked and
   * length-capped (newest kept). A plan with an invalid shape becomes null ('plan-dropped', the record
   * kept in the warning); everything else stays intact.
   */
  function normalizeTraining(raw, warnings) {
    const out = DEFAULT_TRAINING();
    if (raw === undefined || raw === null) return out;
    if (!isPlainObject(raw)) { warn(warnings, 'training-field-invalid', { field: 'training', value: cloneJson(raw) === undefined ? null : cloneJson(raw) }); return out; }
    for (const key of Object.keys(raw)) if (TRAINING_KEYS.indexOf(key) < 0) warn(warnings, 'state-key-dropped', { key: 'training.' + key });
    out.intake = normalizeIntake(raw.intake, warnings);
    out.safety = normalizeSafety(raw.safety, warnings);
    if (raw.plan !== undefined && raw.plan !== null) {
      const checked = normalizePlanRecord(raw.plan);
      if (checked.plan) out.plan = checked.plan;
      else warn(warnings, 'plan-dropped', { reason: checked.reason, record: cloneJson(raw.plan) === undefined ? null : cloneJson(raw.plan) });
    }
    out.history = capNewest(dedupeLast(trainingList(raw.history, 'history', normalizeHistoryEntry, warnings), e => e.id), TRAINING_LIMITS.history, warnings, 'history');
    const fitness = trainingList(raw.fitness, 'fitness', normalizeFitnessEntry, warnings)
      .map((e, i) => ({ e, i })).sort((a, b) => (a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : a.i - b.i)).map(x => x.e);
    out.fitness = capNewest(fitness, TRAINING_LIMITS.fitness, warnings, 'fitness');
    out.dismissed = capNewest(dedupeLast(trainingList(raw.dismissed, 'dismissed', normalizeDismissed, warnings), e => e.key), TRAINING_LIMITS.dismissed, warnings, 'dismissed');
    out.overrides = capNewest(dedupeLast(trainingList(raw.overrides, 'overrides', normalizeOverride, warnings), e => e.date + '|' + e.kind), TRAINING_LIMITS.overrides, warnings, 'overrides');
    const seen = new Set();
    const predictions = trainingList(raw.predictions, 'predictions', normalizePrediction, warnings).filter(e => {
      if (seen.has(e.id)) { warn(warnings, 'training-entry-dropped', { list: 'predictions', index: -1, reason: 'duplicate', record: e }); return false; }
      seen.add(e.id);
      return true;
    });
    out.predictions = capNewest(predictions, TRAINING_LIMITS.predictions, warnings, 'predictions');
    return out;
  }

  // ---------------------------------------------------------------- migration

  /**
   * migrateWithReport(raw) -> { state, warnings, fromVersion, failed }.
   * fromVersion: 1 for legacy (no schemaVersion), the stored version otherwise, null for
   * nothing/junk. Unknown top-level keys are dropped ('state-key-dropped'). Legacy (pre-v2) data
   * also gets its manual/Strava twins merged (mergeLegacyTwins, 'run-twins-merged'). A v2 state only
   * gains the v3 defaults (no run, log or setting of it changes). A state newer than v3 is read as
   * far as v3 understands it ('schema-newer'; load() keeps its raw copy). Never throws.
   */
  function migrateWithReport(raw) {
    const warnings = [];
    try {
      if (raw === undefined || raw === null) return { state: DEFAULT_STATE(), warnings, fromVersion: null, failed: false };
      if (!isPlainObject(raw)) {
        warn(warnings, 'state-not-object', { valueType: Array.isArray(raw) ? 'array' : typeof raw });
        return { state: DEFAULT_STATE(), warnings, fromVersion: null, failed: false };
      }
      const version = toNumber(raw.schemaVersion);
      const fromVersion = Number.isInteger(version) && version >= 1 ? version : 1;
      if (fromVersion > SCHEMA_VERSION) warn(warnings, 'schema-newer', { version: fromVersion });
      for (const key of Object.keys(raw)) {
        if (STATE_KEYS.indexOf(key) < 0 && LEGACY_KEYS.indexOf(key) < 0) warn(warnings, 'state-key-dropped', { key });
      }
      const runList = normalizeRunList(raw.runHistory, warnings, 'runHistory');
      // Only 0.3.x (pre-v2) data can hold unmerged manual/Strava twins; v2+ imports merge them.
      const runHistory = fromVersion < 2 ? mergeLegacyTwins(runList, warnings) : runList;
      const recoveryLogs = normalizeRecoveryList(raw.recoveryLogs, warnings);
      const legacyMilestones = normalizeMilestones(raw.legacyMilestones !== undefined ? raw.legacyMilestones : raw.milestones, warnings);
      const strava = normalizeStrava(raw);
      const hasData = (Array.isArray(raw.runHistory) && raw.runHistory.length > 0) || recoveryLogs.length > 0 || legacyMilestones.length > 0 || strava.connected;
      const profile = normalizeProfile(raw.profile, warnings, hasData);

      // 0.3 kept the ids of runs it had wiped ("Smazat místní běhy") in stravaActivityIds, so a sync
      // never brought them back. Those orphaned ids become ignoredStravaIds (Settings can restore them).
      let orphaned = [];
      if (Array.isArray(raw.stravaActivityIds)) {
        const present = new Set(runHistory.map(run => run.stravaActivityId).filter(Boolean));
        const seen = new Set();
        for (const item of raw.stravaActivityIds.slice(-MAX_IGNORED_STRAVA * 2)) {
          const id = cleanStravaId(item);
          if (id !== null && !present.has(id) && !seen.has(id)) { seen.add(id); orphaned.push(id); }
        }
        if (orphaned.length) warn(warnings, 'strava-ids-orphaned', { count: orphaned.length, ids: orphaned });
        if (fromVersion >= 2) orphaned = [];
      }
      const ignoredList = normalizeIgnoredIds(raw.ignoredStravaIds, warnings);

      const state = {
        schemaVersion: SCHEMA_VERSION,
        profile,
        runHistory,
        recoveryLogs,
        training: normalizeTraining(raw.training, warnings),
        legacyMilestones,
        ignoredStravaIds: orphaned.length ? normalizeIgnoredIds(ignoredList.concat(orphaned), null) : ignoredList,
        ignoredHealthIds: normalizeIgnoredHealthIds(raw.ignoredHealthIds, warnings),
        plannedWorkouts: normalizePlanned(raw.plannedWorkouts, warnings),
        exportLog: normalizeExportLog(raw.exportLog, warnings),
        theme: raw.theme === 'light' ? 'light' : 'dark',
        language: languageOf(raw.language),
        strava,
        intervals: normalizeIntervals(raw.intervals),
        health: normalizeHealth(raw.health),
        ui: normalizeUi(raw.ui)
      };
      return { state, warnings, fromVersion, failed: false };
    } catch (error) {
      warn(warnings, 'migrate-failed', { message: String((error && error.message) || error) });
      return { state: DEFAULT_STATE(), warnings, fromVersion: null, failed: true };
    }
  }

  /** migrate(raw) -> v3 state. Pure, idempotent (migrate(migrate(x)) deep-equals migrate(x)). */
  function migrate(raw) {
    return migrateWithReport(raw).state;
  }

  // ---------------------------------------------------------------- storage

  function stampOf(now) {
    if (typeof now === 'string') {
      const digits = now.replace(/\D/g, '');
      if (digits.length >= 8) return digits.slice(0, 14).padEnd(14, '0');
    }
    const date = now instanceof Date && Number.isFinite(now.getTime()) ? now
      : typeof now === 'number' && Number.isFinite(now) ? new Date(now) : new Date();
    const p = n => String(n).padStart(2, '0');
    return String(date.getFullYear()) + p(date.getMonth() + 1) + p(date.getDate()) + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds());
  }

  function stripBom(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  function storageHas(storage, key) {
    try { const v = storage.getItem(key); return v !== null && v !== undefined; } catch (e) { return false; }
  }

  function isQuotaError(error) {
    return !!error && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22 || error.code === 1014 || /quota/i.test(String(error.message)));
  }

  /**
   * load(storage, { now, key }) -> { state, warnings, recoveredFromCorruption, corruptKey,
   * backupKey, fromVersion, needsSave, restoredKey }.
   * - Nothing stored: defaults. Unreadable storage: defaults + 'storage-read-failed'.
   * - Unparseable or non-object JSON: the raw string is copied to
   *   'veyvo-state-corrupt-<YYYYMMDDHHmmss>' (digits of options.now; '-2', '-3' on collision)
   *   and defaults are returned with recoveredFromCorruption = true.
   * - A legacy (or newer) state is migrated; its raw string is first copied to
   *   'veyvo-state-backup-v<version>' so the original data survives the next save. A different one
   *   that comes later goes to '...-2' (an older version: the first copy stays the first) or takes
   *   the key and moves the previous one to '...-2' (a newer version: the key is always current).
   * - A pre-v3 state next to 'veyvo-state-backup-v3' (0.5 opened the data once): the training data is
   *   taken back from that copy (restoreTraining; warning 'training-restored', restoredKey = the key).
   *   After a successful save the caller passes restoredKey to settleRestore().
   * Never throws. The caller decides when to save (needsSave hints that it should).
   */
  function load(storage, options) {
    const opts = isPlainObject(options) ? options : {};
    const key = typeof opts.key === 'string' && opts.key ? opts.key : STORAGE_KEY;
    const result = (state, extra) => Object.assign({
      state, warnings: [], recoveredFromCorruption: false, corruptKey: null, backupKey: null, fromVersion: null, needsSave: false, restoredKey: null
    }, extra);
    let raw;
    try {
      raw = storage.getItem(key);
    } catch (error) {
      return result(DEFAULT_STATE(), { warnings: [{ code: 'storage-read-failed', message: String((error && error.message) || error) }] });
    }
    if (raw === null || raw === undefined) return result(DEFAULT_STATE());
    const text = typeof raw === 'string' ? raw : String(raw);

    const recover = (reason, extraWarnings) => {
      const warnings = [{ code: 'state-corrupt', reason }].concat(extraWarnings || []);
      const base = CORRUPT_KEY_PREFIX + stampOf(opts.now);
      let corruptKey = base;
      for (let n = 2; storageHas(storage, corruptKey) && n < 1000; n++) corruptKey = base + '-' + n;
      try {
        storage.setItem(corruptKey, text);
      } catch (error) {
        warnings.push({ code: 'corrupt-copy-failed', key: corruptKey, message: String((error && error.message) || error) });
        corruptKey = null;
      }
      return result(DEFAULT_STATE(), { warnings, recoveredFromCorruption: true, corruptKey, needsSave: corruptKey !== null });
    };

    let parsed;
    try { parsed = JSON.parse(stripBom(text)); } catch (error) { return recover('json-invalid'); }
    if (parsed === null) return result(DEFAULT_STATE());
    if (!isPlainObject(parsed)) return recover('not-object');
    const report = migrateWithReport(parsed);
    if (report.failed) return recover('migrate-failed', report.warnings);

    const warnings = report.warnings;
    let backupKey = null;
    if (report.fromVersion !== SCHEMA_VERSION) {
      const kept = keepRawCopy(storage, MIGRATION_BACKUP_PREFIX + report.fromVersion, text, report.fromVersion > SCHEMA_VERSION);
      backupKey = kept.key;
      if (kept.error) warnings.push({ code: 'migration-backup-failed', key: kept.failedKey, message: kept.error });
    }
    let state = report.state, restoredKey = null;
    if (report.fromVersion < SCHEMA_VERSION && key === STORAGE_KEY) {
      const candidate = MIGRATION_BACKUP_PREFIX + SCHEMA_VERSION;
      const restored = restoreTraining(state, storageGet(storage, candidate));
      if (restored.found) restoredKey = candidate;
      if (restored.changed) {
        state = restored.state;
        warnings.push({ code: 'training-restored', key: candidate });
      }
    }
    const needsSave = report.fromVersion !== SCHEMA_VERSION || warnings.length > 0;
    return result(state, { warnings, backupKey, fromVersion: report.fromVersion, needsSave, restoredKey });
  }

  function storageGet(storage, key) {
    try { const v = storage.getItem(key); return typeof v === 'string' ? v : null; } catch (e) { return null; }
  }
  const SECOND_COPY = '-2';
  /**
   * Keeps `text` (the raw string of a state of another schema version) under `key`; nothing to do when
   * it is there already. See load() for what happens to a different copy. -> { key, error?, failedKey? }.
   */
  function keepRawCopy(storage, key, text, newerWins) {
    const write = (k, v) => {
      try { storage.setItem(k, v); return null; } catch (error) { return String((error && error.message) || error); }
    };
    const first = storageGet(storage, key);
    const second = key + SECOND_COPY;
    if (first === text) return { key };
    if (first === null) {
      const error = write(key, text);
      return error ? { key: null, error, failedKey: key } : { key };
    }
    if (!newerWins) {
      if (storageGet(storage, second) === text) return { key: second };
      const error = write(second, text);
      return error ? { key, error, failedKey: second } : { key: second };
    }
    write(second, first);
    const error = write(key, text);
    return error ? { key: null, error, failedKey: key } : { key };
  }

  /**
   * restoreTraining(state, raw) -> { state, found, changed }. state: migrated from a file 0.5 saved; raw:
   * the v3 string 0.5 put aside when it opened 0.6 data. Takes back what 0.5 dropped and nothing else:
   * the training subtree (mergeTraining: the current data wins), the birth year, the goal type and race
   * date (only while the goal distance is still the same), and the recovery logs that only hold 0.6
   * readiness fields (0.5 could neither show nor edit them). A copy none of whose runs is left belongs
   * to data the runner deleted or replaced in 0.5 and is not used. found: raw is a usable v3 state.
   */
  function restoreTraining(state, raw) {
    const none = { state, found: false, changed: false };
    if (typeof raw !== 'string') return none;
    let parsed;
    try { parsed = JSON.parse(stripBom(raw)); } catch (error) { return none; }
    if (!isPlainObject(parsed) || toNumber(parsed.schemaVersion) !== SCHEMA_VERSION) return none;
    const report = migrateWithReport(parsed);
    if (report.failed) return none;
    const kept = report.state;
    const renamed = mergeRuns(state.runHistory, kept.runHistory).renamed.incoming; // twins 0.5 merged since
    const ids = new Set(state.runHistory.map(run => run.id));
    if (kept.profile.onboarded && !state.profile.onboarded) return none;
    if (kept.runHistory.length && !kept.runHistory.some(run => ids.has(run.id) || ids.has(renamed.get(run.id)))) return none;
    const profile = Object.assign({}, state.profile);
    if (profile.birthYear === null) profile.birthYear = kept.profile.birthYear;
    if (profile.goalDistanceKm === kept.profile.goalDistanceKm && profile.goalType === 'race' && profile.raceDate === null) {
      profile.goalType = kept.profile.goalType;
      profile.raceDate = kept.profile.raceDate;
    }
    const days = new Set(state.recoveryLogs.map(log => log.date));
    const only06 = kept.recoveryLogs.filter(log => !days.has(log.date) && log.sleepHours === null && log.fatigue === null && log.soreness === null && !log.note.trim());
    const recoveryLogs = only06.length ? state.recoveryLogs.concat(only06).sort(byDateKey) : state.recoveryLogs;
    const next = Object.assign({}, state, { profile, recoveryLogs, training: mergeTraining(state.training, remapTraining(kept.training, renamed)) });
    return { state: next, found: true, changed: !deepEqual(next, state) };
  }

  /**
   * settleRestore(storage, restoredKey) -> boolean. Call it once the state load() restored is saved: the
   * v3 copy moves to '...-2' (or goes, when there is no room), so the next time 0.5 opens 0.6 data it
   * keeps a fresh copy again.
   */
  function settleRestore(storage, restoredKey) {
    if (typeof restoredKey !== 'string' || restoredKey.indexOf(MIGRATION_BACKUP_PREFIX) !== 0) return false;
    const text = storageGet(storage, restoredKey);
    if (text === null) return false;
    try {
      storage.removeItem(restoredKey);
      try { storage.setItem(restoredKey + SECOND_COPY, text); } catch (error) { /* no room: its content is saved in the state */ }
      return true;
    } catch (error) { return false; }
  }

  /**
   * save(storage, state, { key, release }) -> { ok, error?, bytes?, dropped? }. Writes JSON; never throws.
   * When the storage is full, the copies of already converted data go one by one (the second copies,
   * then 'veyvo-state-backup-v2', then `release`: the restoredKey of load()) until the write fits;
   * dropped names them. When it never fits they are all put back and the error is 'storage-full'.
   * The v1 copy (it holds 0.3 data nothing else has) and corrupt copies are never touched.
   */
  function save(storage, state, options) {
    const opts = isPlainObject(options) ? options : {};
    const key = typeof opts.key === 'string' && opts.key ? opts.key : STORAGE_KEY;
    if (!isPlainObject(state) || state.schemaVersion !== SCHEMA_VERSION) return { ok: false, error: 'state-invalid' };
    let json;
    try { json = JSON.stringify(state); } catch (error) { return { ok: false, error: 'serialize-failed' }; }
    const write = () => {
      try { storage.setItem(key, json); return null; } catch (error) { return isQuotaError(error) ? 'storage-full' : 'storage-write-failed'; }
    };
    let error = write();
    if (!error) return { ok: true, bytes: json.length };
    if (error !== 'storage-full' || typeof storage.removeItem !== 'function') return { ok: false, error };
    const spare = [];
    for (let v = 2; v <= SCHEMA_VERSION; v++) spare.push(MIGRATION_BACKUP_PREFIX + v + SECOND_COPY);
    for (let v = 2; v < SCHEMA_VERSION; v++) spare.push(MIGRATION_BACKUP_PREFIX + v);
    if (typeof opts.release === 'string' && opts.release.indexOf(MIGRATION_BACKUP_PREFIX) === 0) spare.push(opts.release);
    const removed = [];
    for (const k of spare) {
      const text = storageGet(storage, k);
      if (text === null) continue;
      try { storage.removeItem(k); } catch (e) { continue; }
      removed.push([k, text]);
      error = write();
      if (!error) return { ok: true, bytes: json.length, dropped: removed.map(r => r[0]) };
      if (error !== 'storage-full') break;
    }
    for (const [k, text] of removed) { try { storage.setItem(k, text); } catch (e) { /* it fitted before */ } }
    return { ok: false, error };
  }

  /**
   * takeRawCopies(storage) -> { key: text } of every raw copy of older data next to the state
   * ('veyvo-state-backup-v*', 'veyvo-state-corrupt-*'), removed from the storage: "Smazat všechna data" must not
   * leave runs or health answers behind. putRawCopies(storage, copies) puts them back (Undo). Never throw.
   */
  function takeRawCopies(storage) {
    const out = {};
    try {
      const keys = [];
      for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
      keys.filter(k => typeof k === 'string' && (k.indexOf(MIGRATION_BACKUP_PREFIX) === 0 || k.indexOf(CORRUPT_KEY_PREFIX) === 0)).forEach(k => {
        const text = storageGet(storage, k);
        try { storage.removeItem(k); if (text !== null) out[k] = text; } catch (error) { /* stays */ }
      });
    } catch (error) { /* storage unavailable */ }
    return out;
  }
  function putRawCopies(storage, copies) {
    Object.keys(copies || {}).forEach(k => { try { storage.setItem(k, copies[k]); } catch (error) { /* no room */ } });
  }

  // ---------------------------------------------------------------- backups

  function nutritionValue(raw) {
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(stripBom(raw)); } catch (error) { return null; }
    }
    return isPlainObject(value) ? cloneJson(value) : null;
  }

  /**
   * exportBackup(state, nutritionRaw, { appVersion, exportedAt }) -> pretty JSON string
   * { app: 'VEYVO', kind: 'backup', schemaVersion: 3, appVersion, exportedAt, state, nutrition }.
   * (0.5.0 and older refuse a v3 backup with 'schema-newer'; this version reads backups v1..v3.)
   * state is normalized with migrate(); nutritionRaw is the 'veyvo-pre-run-v1' string (or object);
   * anything that is not a JSON object becomes null.
   */
  /**
   * legacyExtras(raw) -> { key: value } of the pre-0.4 top-level keys that migrate() drops (chatHistory,
   * weekReviews, weekPlans, aiPlans, ...), from the raw 'veyvo-state-backup-v1' string or object; null if none.
   */
  function legacyExtras(raw) {
    let value = raw;
    if (typeof raw === 'string') {
      try { value = JSON.parse(stripBom(raw)); } catch (error) { return null; }
    }
    if (!isPlainObject(value)) return null;
    const out = {};
    let any = false;
    for (const key of Object.keys(value)) {
      if (!safeKey(key) || STATE_KEYS.indexOf(key) >= 0 || LEGACY_KEYS.indexOf(key) >= 0) continue;
      const copy = cloneJson(value[key]);
      if (copy === undefined) continue;
      out[key] = copy;
      any = true;
    }
    return any ? out : null;
  }

  function exportBackup(state, nutritionRaw, meta) {
    const m = isPlainObject(meta) ? meta : {};
    const exportedAt = m.exportedAt instanceof Date && Number.isFinite(m.exportedAt.getTime()) ? m.exportedAt.toISOString() : textOrNull(m.exportedAt, 64);
    const doc = {
      app: 'VEYVO',
      kind: 'backup',
      schemaVersion: SCHEMA_VERSION,
      appVersion: textOrNull(m.appVersion, 40),
      exportedAt,
      state: migrate(state),
      nutrition: nutritionValue(nutritionRaw)
    };
    // meta.legacy: the raw 0.3 state ('veyvo-state-backup-v1'); the keys 0.4 no longer reads travel along.
    const legacy = m.legacy === undefined || m.legacy === null ? null : legacyExtras(m.legacy);
    if (legacy) doc.legacy = legacy;
    return JSON.stringify(doc, null, 2);
  }

  /** 'veyvo-backup-2026-11-27-1015.json' from an ISO timestamp ('veyvo-backup-2026-11-27.json' from a date key). */
  function backupFileName(exportedAt) {
    const text = exportedAt instanceof Date && Number.isFinite(exportedAt.getTime()) ? exportedAt.toISOString() : String(exportedAt || '');
    const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(text.trim());
    if (!m || !isDateKey(m[1])) return 'veyvo-backup.json';
    return 'veyvo-backup-' + m[1] + (m[2] ? '-' + m[2] + m[3] : '') + '.json';
  }

  /**
   * parseBackup(text) -> { ok: true, state, nutrition, warnings, appVersion, exportedAt, error: null }
   * or { ok: false, error } with error in: 'not-text', 'empty', 'too-large', 'json-invalid',
   * 'not-backup', 'wrong-app', 'wrong-kind', 'schema-invalid', 'schema-newer', 'state-invalid'.
   */
  function parseBackup(text) {
    const fail = error => ({ ok: false, state: null, nutrition: null, warnings: [], legacy: null, appVersion: null, exportedAt: null, error });
    if (typeof text !== 'string') return fail('not-text');
    if (text.length > LIMITS.maxBackupChars) return fail('too-large');
    const body = stripBom(text).trim();
    if (!body) return fail('empty');
    let doc;
    try { doc = JSON.parse(body); } catch (error) { return fail('json-invalid'); }
    if (!isPlainObject(doc)) return fail('not-backup');
    if (doc.app !== 'VEYVO') return fail('wrong-app');
    if (doc.kind !== 'backup') return fail('wrong-kind');
    if (!Number.isInteger(doc.schemaVersion) || doc.schemaVersion < 1) return fail('schema-invalid');
    if (doc.schemaVersion > SCHEMA_VERSION) return fail('schema-newer');
    if (!isPlainObject(doc.state)) return fail('state-invalid');
    const report = migrateWithReport(doc.state);
    if (report.failed) return fail('state-invalid');
    const warnings = report.warnings;
    let nutrition = null;
    if (isPlainObject(doc.nutrition)) nutrition = cloneJson(doc.nutrition);
    else if (doc.nutrition !== undefined && doc.nutrition !== null) warn(warnings, 'nutrition-dropped', {});
    return {
      ok: true, state: report.state, nutrition, warnings, legacy: legacyExtras(doc.legacy),
      appVersion: textOrNull(doc.appVersion, 40), exportedAt: textOrNull(doc.exportedAt, 64), error: null
    };
  }

  /**
   * applyBackup(current, parsed, { mode: 'replace' | 'merge' }) -> { ok, mode, state, nutrition, stats, warnings }.
   * replace: the backup state as is. merge: runs via mergeRuns, recovery logs and milestones
   * added where missing (current wins on the same date); profile, theme, language and
   * connections stay current unless the current profile is not onboarded yet; the training
   * subtree merges by mergeTraining (current plan wins, logs are unions). Health answers and pain never get
   * weaker in a merge (safestScreening, keepPain).
   */
  /**
   * Merge of two normalized training subtrees (current wins, as everywhere in merge): the plan, the
   * intake and the screening are the current ones when set, else the incoming ones; history and the
   * prediction log are unions by id, fitness entries a union by (at, score, source) sorted by date,
   * overrides a union by (date, kind) and declined proposals a union by key. A list at its cap keeps
   * every current entry; the newest incoming-only ones fill the room that is left.
   */
  function mergeTraining(a, b) {
    const cur = isPlainObject(a) ? a : DEFAULT_TRAINING(), inc = isPlainObject(b) ? b : DEFAULT_TRAINING();
    const intakeSet = i => isPlainObject(i) && Object.keys(i).some(k => i[k] !== null);
    const union = (x, y, keyOf, dateOf, max) => {
      const seen = new Set(x.map(keyOf));
      const sorted = list => list.map((e, i) => ({ e, i, d: dateOf(e) || '' })).sort((p, q) => (p.d < q.d ? -1 : p.d > q.d ? 1 : p.i - q.i)).map(r => r.e);
      const extra = sorted(y.filter(e => !seen.has(keyOf(e))));
      const room = Math.max(0, max - x.length);
      const kept = extra.slice(Math.max(0, extra.length - room));
      if (!x.length && y.length <= max) return y;
      return kept.length ? sorted(x.concat(kept)) : x;
    };
    const fitness = union(cur.fitness, inc.fitness, e => e.at + '|' + e.score + '|' + e.source, e => e.at, TRAINING_LIMITS.fitness);
    // health answers: the newer ones, any "yes" of the same day; a confirmation belongs to the answers (or the pain) of
    // its own side: it never crosses over
    const screening = safestScreening(cur.safety.screening, inc.safety.screening);
    const own = deepEqual(screening, cur.safety.screening) ? confirmationsOf(cur.safety) : deepEqual(screening, inc.safety.screening) ? confirmationsOf(inc.safety) : {};
    if (answersClash(cur.safety.screening, inc.safety.screening)) delete own.doctorConfirmedAt;
    let intake = intakeSet(cur.intake) ? cur.intake : inc.intake;
    if (intakeSet(cur.intake) && inc.intake.injury === true && cur.intake.injury !== true && (inc.intake.at || '') >= (cur.intake.at || '')) intake = Object.assign({}, intake, { injury: true });
    const out = {
      intake,
      safety: Object.assign({ screening, firstMarathonAdvice: cur.safety.firstMarathonAdvice || inc.safety.firstMarathonAdvice }, own),
      plan: cur.plan || inc.plan,
      history: union(cur.history, inc.history, e => e.id, e => e.startDate, TRAINING_LIMITS.history),
      fitness,
      dismissed: union(cur.dismissed, inc.dismissed, e => e.key, e => e.at, TRAINING_LIMITS.dismissed),
      overrides: union(cur.overrides, inc.overrides, e => e.date + '|' + e.kind, e => e.at, TRAINING_LIMITS.overrides),
      predictions: union(cur.predictions, inc.predictions, e => e.id, e => e.raceDate, TRAINING_LIMITS.predictions)
    };
    // The plan that stays active is never also an archived history entry.
    if (out.plan) out.history = out.history.filter(e => e.id !== out.plan.id);
    return normalizeTraining(out, null);
  }

  function applyBackup(current, parsed, options) {
    const mode = isPlainObject(options) && options.mode === 'merge' ? 'merge' : 'replace';
    if (!parsed || parsed.ok !== true || !isPlainObject(parsed.state)) return { ok: false, mode, error: 'backup-invalid', state: current, nutrition: null, stats: null, warnings: [] };
    const incoming = migrate(parsed.state);
    if (mode === 'replace') return { ok: true, mode, state: incoming, nutrition: parsed.nutrition || null, stats: null, warnings: [] };
    const base = migrate(current);
    // A Strava run deleted on either side stays deleted (the same rule as importStravaRuns), so the
    // runs and ignoredStravaIds agree: incoming runs on the merged ignore list are skipped. The same
    // goes for Apple Health workouts and ignoredHealthIds.
    const ignoredSet = new Set(base.ignoredStravaIds.concat(incoming.ignoredStravaIds));
    const ignoredHealthSet = new Set(base.ignoredHealthIds.concat(incoming.ignoredHealthIds));
    const keptHere = new Set(base.runHistory.map(run => run.stravaActivityId).filter(Boolean));
    const keptHealthHere = new Set(base.runHistory.map(run => run.healthId).filter(Boolean));
    const incomingRuns = incoming.runHistory.filter(run => !(run.stravaActivityId && ignoredSet.has(run.stravaActivityId)) &&
      !(run.healthId && ignoredHealthSet.has(run.healthId)));
    const merged = mergeRuns(base.runHistory, incomingRuns);
    const days = new Set(base.recoveryLogs.map(log => log.date)), there = new Map(incoming.recoveryLogs.map(log => [log.date, log]));
    // ill and pain of either side stay
    const here = base.recoveryLogs.map(log => {
      const other = there.get(log.date), add = {};
      for (const k of ['ill', 'pain']) if (other && other[k] === true && log[k] !== true) add[k] = true;
      return Object.keys(add).length ? Object.assign({}, log, add) : log;
    });
    const recoveryLogs = here.concat(incoming.recoveryLogs.filter(log => !days.has(log.date)))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const seen = new Set(base.legacyMilestones.map(m => m.date + '\n' + m.label));
    const legacyMilestones = base.legacyMilestones.concat(incoming.legacyMilestones.filter(m => !seen.has(m.date + '\n' + m.label)));
    const profile = base.profile.onboarded ? base.profile : incoming.profile;
    // A run this device still has wins over the backup's deletion of it (current wins, as everywhere in merge).
    // At the cap the current ids stay and the newest incoming ones fill the room that is left.
    const withRoom = (here, there, max) => {
      const known = new Set(here);
      const extra = there.filter(id => !known.has(id));
      return here.concat(extra.slice(Math.max(0, extra.length - Math.max(0, max - here.length))));
    };
    const ignoredStravaIds = normalizeIgnoredIds(withRoom(base.ignoredStravaIds, incoming.ignoredStravaIds.filter(id => !keptHere.has(id)), MAX_IGNORED_STRAVA), null);
    const ignoredHealthIds = normalizeIgnoredHealthIds(withRoom(base.ignoredHealthIds, incoming.ignoredHealthIds.filter(id => !keptHealthHere.has(id)), HEALTH.maxIgnored), null);
    const plannedDates = new Set(base.plannedWorkouts.map(p => p.date));
    const plannedWorkouts = base.plannedWorkouts.concat(incoming.plannedWorkouts.filter(p => !plannedDates.has(p.date)))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const exportKeys = new Set(base.exportLog.map(e => e.at + '\n' + e.workoutId + '\n' + e.format));
    const exportLog = normalizeExportLog(base.exportLog.concat(incoming.exportLog.filter(e => !exportKeys.has(e.at + '\n' + e.workoutId + '\n' + e.format)))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), null);
    const training = mergeTraining(remapTraining(base.training, merged.renamed.existing), remapTraining(incoming.training, merged.renamed.incoming));
    const draft = Object.assign({}, base, { profile, runHistory: merged.runs, recoveryLogs, training, legacyMilestones, ignoredStravaIds, ignoredHealthIds, plannedWorkouts, exportLog });
    const kept = training.safety;
    const state = withConfirmations(draft, [base, incoming].map(x => ({
      state: x, painClearedAt: kept.painClearedAt && x.training.safety.painClearedAt === kept.painClearedAt ? kept.painClearedAt : null,
      doctorConfirmedAt: kept.doctorConfirmedAt && x.training.safety.doctorConfirmedAt === kept.doctorConfirmedAt ? kept.doctorConfirmedAt : null
    })));
    return {
      ok: true, mode, state, nutrition: parsed.nutrition || null,
      stats: { added: merged.added, updated: merged.updated, unchanged: merged.unchanged, invalid: merged.invalid, ignored: incoming.runHistory.length - incomingRuns.length },
      warnings: merged.warnings
    };
  }

  // ---------------------------------------------------------------- health answers and pain in a merge
  // Whatever is merged: the newer answers win; on the same day (or without a date) any "yes" wins. A merge never
  // makes an active restriction disappear.

  /** One of two screenings: the newer one, on the same day every "yes" of both. */
  function safestScreening(a, b) {
    if (!a || !b) return a || b || null;
    if (a.version !== b.version) return a.version > b.version ? a : b;
    if (a.at !== b.at) return a.at > b.at ? a : b;
    const answers = a.answers.map((yes, i) => yes || b.answers[i]);
    return { version: a.version, at: a.at, answers, cleared: answers.every(x => x === false) };
  }
  /** Different answers of one day: a doctor's confirmation of one of them does not cover the other. */
  const answersClash = (a, b) => !!a && !!b && a.at === b.at && !deepEqual(a.answers, b.answers);
  const painRank = p => (isPlainObject(p) ? (p.level === null || p.level === undefined ? 4 : p.level) : -1);
  /** Pain reported on either copy of a run stays, the stronger one. */
  function keepPain(merged, a, b) {
    if (!isPlainObject(a.pain) && !isPlainObject(b.pain)) return merged;
    const out = Object.assign({}, merged, { pain: painRank(b.pain) > painRank(a.pain) ? b.pain : a.pain });
    if (painRank(out.pain) > 0 && (a.completion === 'stopped' || b.completion === 'stopped')) out.completion = 'stopped';
    return out;
  }
  /** Two logs of one day: the first one's values, its blanks from the second; ill and pain stay when either says so. */
  function mergeLogs(a, b) {
    const out = Object.assign({}, b, a);
    for (const k of RECOVERY_KEYS) if (blank(out[k]) && filled(b[k])) out[k] = b[k];
    if (!a.note && b.note) out.note = b.note;
    for (const k of ['ill', 'pain']) if (a[k] === true || b[k] === true) out[k] = true;
    return out;
  }
  /** The dated pain of a state: [{ date, hash }]. */
  function painEvidence(state) {
    const out = [];
    for (const r of state.runHistory) if (painRank(r.pain) > 0) out.push({ date: r.date, hash: 'run|' + r.date + '|' + digestOf(r.pain) + '|' + (r.completion === 'stopped') });
    for (const l of state.recoveryLogs) if (l.pain === true) out.push({ date: l.date, hash: 'log|' + l.date });
    return out;
  }
  /**
   * The confirmations a merged state may keep. "A doctor cleared me" belongs to the answers it was given for, "the pain
   * is gone" holds only against pain the confirming side knew (or that is older than the confirmation).
   * candidates: [{ state, painClearedAt, doctorConfirmedAt }], the first usable one wins.
   */
  function safeConfirmations(merged, candidates) {
    const out = {}, evidence = painEvidence(merged);
    for (const c of candidates) {
      const safety = c.state.training.safety;
      if (!out.doctorConfirmedAt && c.doctorConfirmedAt && deepEqual(safety.screening, merged.training.safety.screening)) out.doctorConfirmedAt = c.doctorConfirmedAt;
      if (!out.painClearedAt && c.painClearedAt) {
        const known = new Set(painEvidence(c.state).map(e => e.hash));
        if (evidence.every(e => e.date < c.painClearedAt || known.has(e.hash))) out.painClearedAt = c.painClearedAt;
      }
    }
    return confirmationsOf(out);   // the key order of normalizeSafety
  }
  function withConfirmations(state, candidates) {
    const safety = { screening: state.training.safety.screening, firstMarathonAdvice: state.training.safety.firstMarathonAdvice };
    return Object.assign({}, state, { training: Object.assign({}, state.training, { safety: Object.assign(safety, safeConfirmations(state, candidates)) }) });
  }

  // ---------------------------------------------------------------- three-way merge (the account's backup)

  /** JSON with sorted keys: the same value gives the same text on every device. */
  function stableText(value) {
    if (Array.isArray(value)) return '[' + value.map(v => (v === undefined ? 'null' : stableText(v))).join(',') + ']';
    if (isPlainObject(value)) return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stableText(value[k])).join(',') + '}';
    return JSON.stringify(value === undefined ? null : value);
  }
  /** A 53-bit hash (cyrb53) of a value: only tells "the same" from "changed". */
  function digestOf(value) {
    const text = stableText(value);
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  }

  const MERGE_VERSION = 2;
  // Raise it whenever migrate() starts to write something differently: a digest of the old form would make every entry
  // look changed (tests/store-merge.test.js notices). A device then compares with the downloaded content instead.
  const MERGE_NORM = 1;
  const LIST_KEYS = Object.freeze({
    history: e => e.id, fitness: e => e.at + '|' + e.score + '|' + e.source, dismissed: e => e.key,
    overrides: e => e.date + '|' + e.kind, predictions: e => e.id
  });
  const exportKey = e => e.at + '\n' + e.workoutId + '\n' + e.format;
  const milestoneKey = m => m.date + '\n' + m.label;
  const goalOf = p => ({ goalType: p.goalType, goalDistanceKm: p.goalDistanceKm, targetSeconds: p.targetSeconds, raceDate: p.raceDate });
  /** The independent single values of a state. */
  function partsOf(state, nutrition) {
    const p = state.profile, t = state.training, s = t.safety;
    return {
      name: p.name, birthYear: p.birthYear, onboarded: p.onboarded, goal: goalOf(p), days: p.days, theme: state.theme, language: state.language,
      plan: t.plan, intake: t.intake, screening: s.screening, firstMarathonAdvice: s.firstMarathonAdvice, painClearedAt: s.painClearedAt || null,
      doctorConfirmedAt: s.doctorConfirmedAt || null, nutrition: nutrition || null
    };
  }
  // keys are hashed too: the digest names no dates, runs or entries
  const keyHash = key => '=' + digestOf(String(key));
  const digestMap = (list, keyOf) => { const out = {}; for (const e of list) out[keyHash(keyOf(e))] = digestOf(e); return out; };

  /**
   * mergeDigest(state, nutrition) -> what mergeThreeWay needs to know about a common ancestor: a short hash per run,
   * log, entry and part, no content (pain: only place and level of the runs that have some). Plain JSON.
   */
  function mergeDigest(state, nutrition) {
    const s = migrate(state), parts = partsOf(s, nutritionValue(nutrition)), out = { v: MERGE_VERSION, n: MERGE_NORM, parts: {}, lists: {}, pain: {} };
    for (const k of Object.keys(parts)) out.parts[k] = digestOf(parts[k]);
    out.runs = digestMap(s.runHistory, r => r.id);
    out.logs = digestMap(s.recoveryLogs, l => l.date);
    out.planned = digestMap(s.plannedWorkouts, x => x.date);
    for (const k of Object.keys(LIST_KEYS)) out.lists[k] = digestMap(s.training[k], LIST_KEYS[k]);
    for (const r of s.runHistory) if (painRank(r.pain) > 0) out.pain[keyHash(r.id)] = { area: r.pain.area, level: r.pain.level, stopped: r.completion === 'stopped' };
    out.strava = s.ignoredStravaIds.map(keyHash);
    out.health = s.ignoredHealthIds.map(keyHash);
    return out;
  }
  function isMergeDigest(d) {
    return isPlainObject(d) && d.v === MERGE_VERSION && d.n === MERGE_NORM && isPlainObject(d.pain) && isPlainObject(d.parts) && isPlainObject(d.lists) && isPlainObject(d.runs) && isPlainObject(d.logs) &&
      isPlainObject(d.planned) && Object.keys(LIST_KEYS).every(k => isPlainObject(d.lists[k])) && Array.isArray(d.strava) && Array.isArray(d.health);
  }

  /**
   * deletedPain(base, digest, gone) -> [{ k, area, level, stopped }]: the pain of runs that were in `base` (or gone
   * earlier) and are not in `digest` any more. It travels with a backup: a run that another device edited survives its
   * deletion, and then keeps the pain only the deleted version had.
   */
  function deletedPain(base, digest, gone) {
    const out = new Map((gone || []).map(g => [g.k, g]));
    if (isMergeDigest(base)) for (const k of Object.keys(base.pain)) out.set(k.slice(1), Object.assign({ k: k.slice(1) }, base.pain[k]));
    return Array.from(out.values()).filter(g => !hasOwn(digest.runs, '=' + g.k)).slice(-200);
  }

  /**
   * Three-way merge of two lists by key. Unchanged on one side: the other side's version (or its deletion); changed
   * on both: both(ours, theirs); deleted on one side and changed on the other: the changed entry stays.
   * -> { list: theirs' order, then what only we have, newOurs, newTheirs: entries the other side does not have }
   */
  function mergeList(ours, theirs, base, keyOf, both) {
    const mine = new Map(ours.map(e => [keyOf(e), e])), known = key => { const k = keyHash(key); return hasOwn(base, k) ? base[k] : undefined; };
    const list = [], newOurs = [], newTheirs = [], seen = new Set();
    for (const t of theirs) {
      const key = keyOf(t);
      if (seen.has(key)) continue;
      seen.add(key);
      const b = known(key), th = digestOf(t);
      if (mine.has(key)) {
        const o = mine.get(key), oh = digestOf(o);
        list.push(oh === th || oh === b ? t : th === b ? o : both(o, t));
      } else if (b === undefined || th !== b) { list.push(t); newTheirs.push(t); }
    }
    for (const [key, o] of mine) {
      if (seen.has(key)) continue;
      const b = known(key);
      if (b === undefined || digestOf(o) !== b) { list.push(o); newOurs.push(o); }
    }
    return { list, newOurs, newTheirs };
  }

  /** Runs by activity and by day: take(run) -> the first one left that is the same run (VeyvoStore's duplicate rule), or null. */
  function runIndex(runs) {
    const strava = new Map(), health = new Map(), days = new Map(), used = new Set();
    for (const r of runs) {
      if (r.stravaActivityId) strava.set(r.stravaActivityId, r);
      if (r.healthId) health.set(r.healthId, r);
      if (!days.has(r.date)) days.set(r.date, []);
      days.get(r.date).push(r);
    }
    const free = r => (r && !used.has(r) ? r : null);
    return {
      take(run) {
        const twin = free(run.stravaActivityId && strava.get(run.stravaActivityId)) || free(run.healthId && health.get(run.healthId)) ||
          (run.separate === true ? null : (days.get(run.date) || []).find(x => !used.has(x) && x.separate !== true && isDuplicateRun(x, run)) || null);
        if (twin) used.add(twin);
        return twin;
      }
    };
  }

  /**
   * mergeThreeWay({ state, nutrition }, parsed, base, { today, atomic, gone }?) -> { ok, state, nutrition, stats }.
   * ours: this device; parsed: a parsed backup (parseBackup) that other devices wrote since; base: mergeDigest of the
   * content both started from. Per run, log, entry and part: what only one side changed is taken, a deletion only when
   * the other side left the entry as it was, and when both changed it nothing is lost silently: an edited entry stays
   * over a deletion, two edits of a run or a log keep ours with theirs filling the blanks (and any pain), other parts
   * keep ours. Health answers follow safestScreening. Connections and ui belong to the device and stay ours.
   * atomic: the plan, its changes and the accepted fitness come from one side as a whole (used when the mixture would
   * not be a valid plan). Without a usable base it is the two-way merge of applyBackup.
   * gone: deletedPain of the other side's backup.
   * stats: { added, updated, removed } runs of this device (a run that lives on under the id of its Strava or Health copy
   * is not removed), logsRemoved, planLost (the plan is gone without an entry in the history). Pure.
   */
  function mergeThreeWay(ours, parsed, base, options) {
    const opts = isPlainObject(options) ? options : {};
    if (!isPlainObject(ours) || !parsed || parsed.ok !== true || !isPlainObject(parsed.state)) return { ok: false, error: 'backup-invalid', state: ours && ours.state, nutrition: null, stats: null };
    const o = migrate(ours.state), oNut = nutritionValue(ours.nutrition), t = migrate(parsed.state), tNut = nutritionValue(parsed.nutrition);
    const countOf = state => {
      const before = digestMap(o.runHistory, r => r.id), after = digestMap(state.runHistory, r => r.id);
      const keys = Object.keys(after), fresh = runIndex(state.runHistory.filter(r => !hasOwn(before, keyHash(r.id))));
      let added = keys.filter(k => !hasOwn(before, k)).length, updated = keys.filter(k => hasOwn(before, k) && before[k] !== after[k]).length, removed = 0;
      for (const r of o.runHistory) {
        if (hasOwn(after, keyHash(r.id))) continue;
        const twin = fresh.take(r);
        if (twin) { added -= 1; updated += 1; } else removed += 1;
      }
      const dates = new Set(state.recoveryLogs.map(l => l.date)), plan = o.training.plan;
      return { added, updated, removed, logsRemoved: o.recoveryLogs.filter(l => !dates.has(l.date)).length,
        planLost: !!plan && !(state.training.plan && state.training.plan.id === plan.id) && !state.training.history.some(e => e.id === plan.id) };
    };
    if (!isMergeDigest(base)) {
      const r = applyBackup(o, parsed, { mode: 'merge' });
      return r.ok ? { ok: true, state: r.state, nutrition: oNut || tNut, stats: countOf(r.state) } : { ok: false, error: r.error, state: o, nutrition: oNut, stats: null };
    }

    const op = partsOf(o, oNut), tp = partsOf(t, tNut), side = {};
    for (const k of Object.keys(op)) {
      const oh = digestOf(op[k]), th = digestOf(tp[k]), b = base.parts[k];
      side[k] = oh === th ? 'same' : oh === b ? 'theirs' : th === b ? 'ours' : 'both';
    }
    const pick = k => (side[k] === 'theirs' ? tp[k] : op[k]);

    // runs: by id, then the same run recorded on both sides under two ids
    const keepOurs = (a, b) => keepPain(combineRuns(a, b), a, b);
    const merged = mergeList(o.runHistory, t.runHistory, base.runs, r => r.id, keepOurs);
    const baseStrava = new Set(base.strava), baseHealth = new Set(base.health), oStrava = new Set(o.ignoredStravaIds), oHealth = new Set(o.ignoredHealthIds);
    const freshlyIgnored = r => (r.stravaActivityId && oStrava.has(r.stravaActivityId) && !baseStrava.has(keyHash(r.stravaActivityId))) ||
      (r.healthId && oHealth.has(r.healthId) && !baseHealth.has(keyHash(r.healthId)));
    const renames = { ours: new Map(), theirs: new Map() }, drop = new Set(), replace = new Map();
    // a run that survives its deletion on the other side keeps the pain of the deleted version
    const gone = new Map((Array.isArray(opts.gone) ? opts.gone : []).map(g => ['=' + g.k, g]));
    if (gone.size) {
      merged.newOurs.forEach((r, i) => {
        const g = gone.get(keyHash(r.id));
        if (!g) return;
        const one = normalizeRun(keepPain(r, r, { pain: { area: g.area, level: g.level }, completion: g.stopped ? 'stopped' : null }), { index: -1, warnings: null }) || r;
        merged.list[merged.list.indexOf(r)] = one;
        merged.newOurs[i] = one;
      });
    }
    const mine = runIndex(merged.newOurs);
    for (const r of merged.newTheirs) {
      // deleted here in the meantime (a Strava or Apple Health run under its activity)
      if (!hasOwn(base.runs, keyHash(r.id)) && freshlyIgnored(r)) { drop.add(r); continue; }
      const twin = mine.take(r);
      if (!twin) continue;
      const one = keepOurs(twin, r);
      if (one.id !== twin.id) renames.ours.set(twin.id, one.id);
      if (one.id !== r.id) renames.theirs.set(r.id, one.id);
      replace.set(r, one);
      drop.add(twin);
    }
    const runs = normalizeRunList(merged.list.filter(r => !drop.has(r)).map(r => replace.get(r) || r), [], 'merged');
    const logs = mergeList(o.recoveryLogs, t.recoveryLogs, base.logs, l => l.date, mergeLogs).list;
    const planned = mergeList(o.plannedWorkouts, t.plannedWorkouts, base.planned, x => x.date, a => a).list;

    // what was deleted on one side and has come back on the other follows the runs that are really here
    const ids = (a, b, known) => {
      const inBase = new Set(known), A = new Set(a), B = new Set(b);
      return b.filter(x => A.has(x) || !inBase.has(keyHash(x))).concat(a.filter(x => !B.has(x) && !inBase.has(keyHash(x))));
    };
    const hereStrava = new Set(runs.map(r => r.stravaActivityId).filter(Boolean)), hereHealth = new Set(runs.map(r => r.healthId).filter(Boolean));
    const ignoredStravaIds = normalizeIgnoredIds(ids(o.ignoredStravaIds, t.ignoredStravaIds, base.strava).filter(x => !hereStrava.has(x)), null);
    const ignoredHealthIds = normalizeIgnoredHealthIds(ids(o.ignoredHealthIds, t.ignoredHealthIds, base.health).filter(x => !hereHealth.has(x)), null);

    // training
    const ot = remapTraining(o.training, renames.ours), tt = remapTraining(t.training, renames.theirs);
    const lists = {};
    for (const k of Object.keys(LIST_KEYS)) {
      lists[k] = mergeList(ot[k], tt[k], base.lists[k], LIST_KEYS[k], k === 'predictions' ? (a, b) => (a.result || !b.result ? a : b) : a => a).list;
    }
    const byDay = key => (a, b) => (String(a[key] || '') < String(b[key] || '') ? -1 : String(a[key] || '') > String(b[key] || '') ? 1 : 0);
    lists.fitness = lists.fitness.slice().sort(byDay('at'));
    lists.history = lists.history.slice().sort(byDay('startDate'));
    lists.predictions = lists.predictions.slice().sort(byDay('raceDate'));
    // (the plan from the remapped side: a lift's run ids follow their twins, 0.9.2)
    const planFrom = side.plan === 'theirs' ? tt : ot, other = side.plan === 'theirs' ? ot : tt;
    const plan = planFrom.plan !== undefined ? planFrom.plan : pick('plan');
    if (opts.atomic) {
      for (const k of ['fitness', 'overrides', 'dismissed', 'predictions']) lists[k] = planFrom[k];
    } else if (plan && other.plan && other.plan.id !== plan.id) {
      // the moves and skips of the days ahead belong to the plan they were made for
      const own = new Set(planFrom.overrides.map(LIST_KEYS.overrides));
      lists.overrides = lists.overrides.filter(e => own.has(LIST_KEYS.overrides(e)) || e.date < plan.createdAt);
    }
    // two different new plans: the one that gives way stays in the history
    if (side.plan === 'both' && tt.plan && plan && tt.plan.id !== plan.id && isDateKey(opts.today) && !lists.history.some(e => e.id === tt.plan.id)) {
      lists.history = lists.history.concat([historyEntryOf(tt.plan, opts.today, null)]);
    }
    if (plan) lists.history = lists.history.filter(e => e.id !== plan.id);
    let intake = pick('intake');
    if (side.intake === 'both') {
      const a = op.intake, b = tp.intake;
      intake = (b.at || '') > (a.at || '') ? b : a;
      if ((a.at || '') === (b.at || '') && (a.injury === true || b.injury === true)) intake = Object.assign({}, intake, { injury: true });
    }
    let screening = pick('screening');
    if (side.screening !== 'same') {
      const newer = side.screening === 'theirs' ? tp.screening : side.screening === 'ours' ? op.screening : null;
      const older = side.screening === 'theirs' ? op.screening : tp.screening;
      // an answer only one side gave since is the newer one: a "yes" whatever the dates say (a clock may be wrong), a
      // "no" unless its own date says otherwise
      screening = newer && (!older || !newer.cleared || newer.at >= older.at) ? newer : newer === null && older && older.cleared && side.screening !== 'both' ? null : safestScreening(op.screening, tp.screening);
    }
    const confirmed = k => (side[k] === 'both' ? (op[k] && tp[k] ? (op[k] < tp[k] ? op[k] : tp[k]) : null) : pick(k));
    const training = normalizeTraining({
      intake, plan, history: lists.history, fitness: lists.fitness, dismissed: lists.dismissed, overrides: lists.overrides, predictions: lists.predictions,
      safety: { screening, firstMarathonAdvice: side.firstMarathonAdvice === 'both' ? op.firstMarathonAdvice || tp.firstMarathonAdvice : pick('firstMarathonAdvice') || op.firstMarathonAdvice || tp.firstMarathonAdvice }
    }, null);

    const unite = (a, b, keyOf) => { const have = new Set(b.map(keyOf)); return b.concat(a.filter(x => !have.has(keyOf(x)))); };
    const exportLog = normalizeExportLog(unite(o.exportLog, t.exportLog, exportKey).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), null);
    const draft = migrate(Object.assign({}, o, {
      profile: Object.assign({}, o.profile, pick('goal'), { name: pick('name'), birthYear: pick('birthYear'), onboarded: o.profile.onboarded || t.profile.onboarded, days: pick('days') }),
      runHistory: runs, recoveryLogs: logs, plannedWorkouts: planned, training, exportLog, ignoredStravaIds, ignoredHealthIds,
      legacyMilestones: unite(o.legacyMilestones, t.legacyMilestones, milestoneKey), theme: pick('theme'), language: pick('language')
    }));
    const clash = side.screening === 'both' && answersClash(op.screening, tp.screening);
    const pain = confirmed('painClearedAt'), doctor = clash ? null : confirmed('doctorConfirmedAt');
    const state = withConfirmations(draft, [o, t].map(s => ({
      state: s,
      painClearedAt: pain && s.training.safety.painClearedAt === pain ? pain : null,
      doctorConfirmedAt: doctor && s.training.safety.doctorConfirmedAt === doctor ? doctor : null
    })));
    return { ok: true, state, nutrition: pick('nutrition'), stats: countOf(state) };
  }

  // ---------------------------------------------------------------- validation

  function validateRunInput(input, today, skipFuture) {
    const errors = [], warnings = [];
    if (!isPlainObject(input)) return { ok: false, run: null, errors: ['input-invalid'], warnings };
    if (!skipFuture && !today) errors.push('today-invalid');

    const date = typeof input.date === 'string' ? input.date.trim() : '';
    if (!date) errors.push('date-required');
    else if (!isDateKey(date)) errors.push('date-invalid');
    else if (!skipFuture && today && date > today) errors.push('date-future');

    let startTime = null;
    if (filled(input.startTime)) {
      startTime = normalizeClock(input.startTime);
      if (startTime === null) errors.push('start-time-invalid');
    }

    let type = 'run';
    if (filled(input.type)) {
      if (RUN_TYPES.indexOf(input.type) >= 0) type = input.type; else errors.push('type-invalid');
    }

    let distance = null;
    if (blank(input.distance)) errors.push('distance-required');
    else {
      const n = toNumber(input.distance);
      if (!Number.isFinite(n)) errors.push('distance-invalid');
      else {
        distance = roundTo(n, 3);
        if (!(distance > 0 && distance <= LIMITS.maxDistanceKm)) { errors.push('distance-range'); distance = null; }
      }
    }

    let movingSeconds = null;
    const fromTime = !filled(input.movingSeconds);
    const durationInput = fromTime ? input.time : input.movingSeconds;
    if (blank(durationInput)) errors.push('duration-required');
    else {
      // time is what people type ('21:02', '1:09:40'); movingSeconds may be a plain number.
      const raw = fromTime || (typeof durationInput === 'string' && durationInput.indexOf(':') >= 0) ? parseClockDuration(durationInput) : toNumber(durationInput);
      if (raw === null || !Number.isFinite(raw)) errors.push('duration-invalid');
      else {
        movingSeconds = Math.round(raw);
        if (!(movingSeconds > 0 && movingSeconds <= LIMITS.maxSeconds)) { errors.push('duration-range'); movingSeconds = null; }
      }
    }

    let effort = null;
    if (filled(input.effort)) {
      const n = toNumber(input.effort);
      if (Number.isInteger(n) && n >= 1 && n <= 10) effort = n; else errors.push('effort-invalid');
    }

    let note = '';
    if (typeof input.note === 'string') {
      note = input.note.normalize('NFC').trim();
      if (charLength(note) > LIMITS.maxNote) errors.push('note-too-long');
    } else if (input.note !== undefined && input.note !== null) errors.push('note-invalid');

    let name = '';
    if (typeof input.name === 'string') {
      name = cleanName(input.name);
      if (charLength(name) > LIMITS.maxRunName) errors.push('run-name-too-long');
    } else if (input.name !== undefined && input.name !== null) errors.push('run-name-invalid');

    // v3 feedback and manual heart rate: written only when the input has the field (null clears it).
    const extra = {};
    const FEEDBACK_ERRORS = { feel: 'feel-invalid', completion: 'completion-invalid', pain: 'pain-invalid', course: 'course-invalid', allOut: 'all-out-invalid', planSessionId: 'plan-session-invalid' };
    for (const field of FEEDBACK_KEYS) {
      if (!hasOwn(input, field) || input[field] === undefined) continue;
      const value = feedbackValue(field, input[field]);
      if (value === INVALID) errors.push(FEEDBACK_ERRORS[field]); else extra[field] = value;
    }
    for (const field of ['averageHeartrate', 'maxHeartrate']) {
      if (!hasOwn(input, field) || input[field] === undefined) continue;
      if (blank(input[field])) { extra[field] = null; continue; }
      const n = toNumber(input[field]);
      if (n > 0 && n <= 300) extra[field] = roundTo(n, 1); else if (errors.indexOf('hr-invalid') < 0) errors.push('hr-invalid');
    }
    if (filled(extra.averageHeartrate) && filled(extra.maxHeartrate) && extra.averageHeartrate > extra.maxHeartrate && errors.indexOf('hr-invalid') < 0) errors.push('hr-invalid');

    if (distance !== null && movingSeconds !== null && movingSeconds / distance < MIN_PLAUSIBLE_PACE) warnings.push('pace-implausible');
    if (errors.length) return { ok: false, run: null, errors, warnings };
    const run = { date, startTime, type, distance, movingSeconds, effort, note };
    if (name) run.name = name;
    Object.assign(run, extra);
    return { ok: true, run, errors, warnings };
  }

  /**
   * validateRun(input, today | { today }) -> { ok, run, errors: [codes], warnings: [codes] }.
   * input: { date 'YYYY-MM-DD', startTime? 'HH:MM', type? code, distance km (number or '5,2'),
   * movingSeconds (number) or time ('21:02', '1:09:40'), effort? 1..10, note?, name?,
   * feel?, completion?, pain? { area, level }, course?, allOut?, planSessionId?, averageHeartrate?,
   * maxHeartrate? } (the v3 fields are kept only when given; null means "unknown").
   * v3 error codes: feel-invalid, completion-invalid, pain-invalid, course-invalid, all-out-invalid,
   * plan-session-invalid, hr-invalid (0 < bpm <= 300, average <= max).
   * Error codes: input-invalid, today-invalid, date-required, date-invalid, date-future,
   * start-time-invalid, type-invalid, distance-required, distance-invalid, distance-range,
   * duration-required, duration-invalid, duration-range, effort-invalid, note-invalid,
   * note-too-long, run-name-invalid, run-name-too-long. Warning: pace-implausible (< 2:00/km).
   */
  function validateRun(input, options) {
    return validateRunInput(input, todayOf(options), false);
  }

  // ---------------------------------------------------------------- pure edit helpers

  function baseState(state) {
    return isPlainObject(state) ? state : DEFAULT_STATE();
  }
  function runsOf(state) {
    return Array.isArray(state.runHistory) ? state.runHistory.filter(isPlainObject) : [];
  }
  function failure(state, errors, extra) {
    return Object.assign({ ok: false, state, errors, warnings: [], undo: null }, extra || {});
  }
  function findDuplicateId(runs, run, exceptId) {
    const twin = runs.find(other => other.id !== exceptId && isDuplicateRun(other, run));
    return twin ? twin.id : null;
  }

  /**
   * addRun(state, input, { today, nowMs?, id? }) -> { ok, state, run, errors, warnings,
   * duplicateOf, undo: { op: 'add', runId } }. New manual run with id 'm-<nowMs>' (unique).
   * duplicateOf names an existing run that looks like the same activity (not blocking). input.separate:
   * true keeps it counted as a run of its own (VeyvoRuns.countedRuns).
   */
  function addRun(state, input, options) {
    const base = baseState(state);
    const opts = isPlainObject(options) ? options : { today: options };
    const check = validateRun(input, opts);
    if (!check.ok) return failure(base, check.errors, { run: null, warnings: check.warnings, duplicateOf: null });
    const runs = runsOf(base);
    const used = new Set(runs.map(run => run.id));
    let id = typeof opts.id === 'string' && opts.id.trim() && !/^(strava|health)-/.test(opts.id.trim()) && !RESERVED_IDS.has(opts.id.trim()) && !used.has(opts.id.trim()) ? opts.id.trim() : null;
    if (id === null) {
      let n = Number.isFinite(opts.nowMs) ? Math.floor(opts.nowMs) : Date.now();
      while (used.has('m-' + n)) n++;
      id = 'm-' + n;
    }
    const typed = Object.assign({ id, source: 'manual' }, check.run);
    if (isPlainObject(input) && input.separate === true) typed.separate = true; // "Je to jiný běh"
    const run = normalizeRun(typed, { index: -1, warnings: null }) || typed;
    const next = Object.assign({}, base, { runHistory: sortRuns(runs.concat([run])) });
    return { ok: true, state: next, run, errors: [], warnings: check.warnings, duplicateOf: findDuplicateId(runs, run, id), undo: { op: 'add', runId: id } };
  }

  /**
   * updateRun(state, id, patch, { today }) -> { ok, state, run, errors, warnings, undo }.
   * patch may change date, startTime, type, distance, movingSeconds or time, effort, note, name,
   * the v3 feedback (feel, completion, pain, course, allOut, planSessionId; null clears one) and the
   * heart rate (averageHeartrate, maxHeartrate); id, source and Strava fields stay. A heart rate cleared
   * on an imported run stays cleared: the next import does not bring it back (run.hrCleared). A heart rate
   * that only differs by rounding from the stored one is not a change. separate: true / false says the run
   * is (not) a run of its own next to a similar one (VeyvoRuns.countedRuns). The
   * future-date check only applies when the date changes.
   */
  function updateRun(state, id, patch, options) {
    const base = baseState(state);
    const runs = runsOf(base);
    const key = id === undefined || id === null ? '' : String(id);
    const existing = runs.find(run => run.id === key);
    if (!existing) return failure(base, ['run-not-found'], { run: null });
    if (!isPlainObject(patch)) return failure(base, ['input-invalid'], { run: null });
    const candidate = {
      date: existing.date, startTime: existing.startTime, type: existing.type, distance: existing.distance,
      movingSeconds: existing.movingSeconds, effort: existing.effort, note: existing.note, name: existing.name
    };
    for (const field of ['date', 'startTime', 'type', 'distance', 'effort', 'note', 'name'].concat(FEEDBACK_KEYS, ['averageHeartrate', 'maxHeartrate'])) {
      if (hasOwn(patch, field)) candidate[field] = patch[field];
    }
    if (hasOwn(patch, 'movingSeconds')) candidate.movingSeconds = patch.movingSeconds;
    else if (hasOwn(patch, 'time')) { candidate.movingSeconds = undefined; candidate.time = patch.time; }
    const dateChanged = typeof candidate.date !== 'string' || candidate.date.trim() !== existing.date;
    const today = todayOf(isPlainObject(options) ? options : { today: options });
    const check = validateRunInput(candidate, today, !dateChanged);
    if (!check.ok) return failure(base, check.errors, { run: null, warnings: check.warnings });
    const edited = Object.assign({}, existing, check.run);
    if (!check.run.name) delete edited.name;
    const imported = existing.source === 'strava' || existing.source === 'health' || !!existing.healthId;
    const fromHealth = !!existing.healthId || existing.hrUnsure === true;
    const cleared = new Set(hrFieldList(existing.hrCleared) || []), own = new Set(hrFieldList(existing.hrOwn) || []);
    for (const f of HR_FIELDS) {
      if (!hasOwn(check.run, f)) continue;
      if (filled(check.run[f])) {
        // Forms show whole beats: the same value rounded is not an edit and never turns an Apple Health
        // value into the runner's own. Nor does typing one back where a Health value had been emptied.
        if (fromHealth && filled(existing[f]) && Math.round(existing[f]) === Math.round(check.run[f])) {
          edited[f] = existing[f];
          continue;
        }
        if (!(fromHealth && cleared.has(f))) own.add(f); // typed by the runner
        cleared.delete(f);
      } else {
        own.delete(f);
        if (imported && filled(existing[f])) cleared.add(f);
      }
    }
    if (HR_FIELDS.some(f => hasOwn(check.run, f)) && filled(edited.averageHeartrate) && filled(edited.maxHeartrate) && edited.maxHeartrate < edited.averageHeartrate) {
      return failure(base, ['hr-invalid'], { run: null, warnings: check.warnings });
    }
    if (typeof patch.separate === 'boolean') { if (patch.separate) edited.separate = true; else delete edited.separate; }
    edited.hrCleared = Array.from(cleared);
    edited.hrOwn = Array.from(own);
    const run = normalizeRun(edited, { index: -1, warnings: null }) || edited;
    const next = Object.assign({}, base, { runHistory: sortRuns(runs.map(r => (r === existing ? run : r))) });
    return { ok: true, state: next, run, errors: [], warnings: check.warnings, undo: { op: 'update', before: existing } };
  }

  function ignoredOf(state) {
    return Array.isArray(state.ignoredStravaIds) ? state.ignoredStravaIds.filter(id => typeof id === 'string') : [];
  }
  function ignoredHealthOf(state) {
    return Array.isArray(state.ignoredHealthIds) ? state.ignoredHealthIds.map(cleanHealthId).filter(id => id !== null) : [];
  }

  /**
   * deleteRun(state, id) -> { ok, state, run, errors, undo: { op: 'delete', run, index[, ignoredBefore][, ignoredHealthBefore] } }.
   * Deleting a Strava run adds its activity id to ignoredStravaIds so the next sync does not bring it
   * back; a run with an Apple Health workout id (a Health run, or a manual / Strava run that absorbed
   * its Health copy) adds that id to ignoredHealthIds. Undo restores the previous lists.
   */
  function deleteRun(state, id) {
    const base = baseState(state);
    const runs = runsOf(base);
    const key = id === undefined || id === null ? '' : String(id);
    const index = runs.findIndex(run => run.id === key);
    if (index < 0) return failure(base, ['run-not-found'], { run: null });
    const run = runs[index];
    const patch = { runHistory: runs.filter((r, i) => i !== index) };
    const undo = { op: 'delete', run, index };
    const stravaId = stravaIdOf(run);
    const ignored = ignoredOf(base);
    if (stravaId !== null && ignored.indexOf(stravaId) < 0) {
      patch.ignoredStravaIds = normalizeIgnoredIds(ignored.concat([stravaId]), null);
      undo.ignoredBefore = ignored;
    }
    const healthId = healthIdOf(run);
    const ignoredHealth = ignoredHealthOf(base);
    if (healthId !== null && ignoredHealth.indexOf(healthId) < 0) {
      patch.ignoredHealthIds = normalizeIgnoredHealthIds(ignoredHealth.concat([healthId]), null);
      undo.ignoredHealthBefore = ignoredHealth;
    }
    const next = Object.assign({}, base, patch);
    return { ok: true, state: next, run, errors: [], warnings: [], undo };
  }

  /** The state with the runs of a mergeRuns result; training follows the runs whose id changed. */
  function withRuns(base, merged) {
    const next = Object.assign({}, base, { runHistory: merged.runs });
    const training = remapTraining(base.training, merged.renamed.existing);
    if (training !== base.training) next.training = training;
    return next;
  }

  /**
   * importStravaRuns(state, incoming) -> { ok, state, added, updated, unchanged, invalid, ignored, warnings }.
   * Runs whose Strava activity id is in state.ignoredStravaIds are skipped (counted in `ignored`);
   * the rest go through mergeRuns (manual twins keep the typed time, see combineRuns).
   */
  function importStravaRuns(state, incoming) {
    const base = baseState(state);
    const list = Array.isArray(incoming) ? incoming : [];
    const ignored = new Set(ignoredOf(base));
    const kept = list.filter(run => !(isPlainObject(run) && ignored.has(stravaIdOf(run))));
    const merged = mergeRuns(runsOf(base), kept);
    const changed = merged.added > 0 || merged.updated > 0;
    return {
      ok: true, state: changed ? withRuns(base, merged) : base,
      added: merged.added, updated: merged.updated, unchanged: merged.unchanged, invalid: merged.invalid,
      ignored: list.length - kept.length, warnings: merged.warnings
    };
  }

  /**
   * restoreIgnoredStrava(state, ids?) -> { ok, state, removed, errors, undo }. Takes the given activity
   * ids (or all of them) off the ignore list, so the next sync may import those runs again.
   */
  function restoreIgnoredStrava(state, ids) {
    const base = baseState(state);
    const ignored = ignoredOf(base);
    const drop = Array.isArray(ids) ? new Set(ids.map(cleanStravaId).filter(id => id !== null)) : null;
    const keep = drop ? ignored.filter(id => !drop.has(id)) : [];
    return {
      ok: true, state: Object.assign({}, base, { ignoredStravaIds: keep }), removed: ignored.length - keep.length,
      errors: [], warnings: [], undo: { op: 'ignored', before: ignored }
    };
  }

  // ---------------------------------------------------------------- Apple Health import

  /**
   * healthRunFrom(row) -> a normalized Run { id: 'health-<UUID>', source: 'health', healthId, date,
   * startTime, type: 'run', distance, movingSeconds, effort: null, note: '', averageHeartrate,
   * maxHeartrate?, sourceName? } from one VeyvoPlatform.health.importRuns() row, or null when the row
   * has no valid workout id, local date, distance or duration (a treadmill run saved without a
   * distance, for example). Heart rates outside (0, 300] bpm are left out.
   * row: { healthId: HKWorkout UUID, startDate: ISO, date: 'YYYY-MM-DD' (local), startTime: 'HH:MM'
   *        (local), distanceKm, movingSeconds, averageHeartrate, maxHeartrate, sourceName }
   */
  function healthRunFrom(row) {
    if (!isPlainObject(row)) return null;
    const healthId = cleanHealthId(row.healthId);
    const date = typeof row.date === 'string' ? row.date.trim() : '';
    if (healthId === null || !isDateKey(date)) return null;
    const distance = roundTo(toNumber(row.distanceKm), 3);
    if (!(distance > 0 && distance <= LIMITS.maxDistanceKm)) return null;
    const movingSeconds = typeof row.movingSeconds === 'number' ? durationFrom(row.movingSeconds) : null;
    if (movingSeconds === null) return null;
    const bpm = value => {
      const n = typeof value === 'number' ? value : NaN;
      return n > 0 && n <= 300 ? roundTo(n, 1) : null;
    };
    const run = {
      id: 'health-' + healthId, source: 'health', healthId, date, startTime: normalizeClock(row.startTime), type: 'run',
      distance, movingSeconds, effort: null, note: '', averageHeartrate: bpm(row.averageHeartrate)
    };
    const max = bpm(row.maxHeartrate);
    if (max !== null) run.maxHeartrate = max;
    if (typeof row.sourceName === 'string' && cleanName(row.sourceName)) run.sourceName = row.sourceName;
    return normalizeRun(run, { index: -1, warnings: null });
  }

  /**
   * importHealthRuns(state, rows, { at }) -> { ok, state, added, updated, unchanged, invalid, ignored, twins, warnings }.
   * rows: VeyvoPlatform.health.importRuns() answers (see healthRunFrom). Workouts on
   * ignoredHealthIds are skipped (`ignored`); two rows that are one run (two apps wrote it into
   * Health, isDuplicateRun) become one record (`twins`); the rest goes through mergeRuns, so a
   * manual or Strava twin keeps its own values and only gains what Health adds (start time, heart
   * rate, the writing app, the workout id). state.health becomes { enabled: true, lastImport: at,
   * lastError: null }; `at` is the ISO time of the import (nothing reads the clock here).
   */
  function importHealthRuns(state, rows, options) {
    const base = baseState(state);
    const opts = isPlainObject(options) ? options : {};
    const list = Array.isArray(rows) ? rows : [];
    const ignored = new Set(ignoredHealthOf(base));
    const incoming = [];
    let invalid = 0, ignoredCount = 0, twins = 0;
    for (const row of list) {
      const run = healthRunFrom(row);
      if (!run) { invalid++; continue; }
      if (ignored.has(run.healthId)) { ignoredCount++; continue; }
      const twin = incoming.findIndex(other => other.healthId === run.healthId || isDuplicateRun(other, run));
      if (twin >= 0) { incoming[twin] = combineRuns(incoming[twin], run); twins++; continue; }
      incoming.push(run);
    }
    const merged = mergeRuns(runsOf(base), incoming);
    const health = Object.assign(normalizeHealth(base.health), { enabled: true, lastError: null });
    const at = isoOrNull(opts.at);
    if (at) health.lastImport = at;
    const next = Object.assign({}, base, { health });
    if (merged.added > 0 || merged.updated > 0) Object.assign(next, withRuns(next, merged));
    return {
      ok: true, state: next, added: merged.added, updated: merged.updated, unchanged: merged.unchanged,
      invalid: invalid + merged.invalid, ignored: ignoredCount, twins, warnings: merged.warnings
    };
  }

  /**
   * healthImportSince(state, now) -> ISO timestamp the next Apple Health import reads from: the
   * first import (or a lastImport in the future) reads HEALTH.firstImportDays (90) back, later ones
   * start HEALTH.overlapDays (7) before the last import, because watch apps often sync a run into
   * Health hours or days after it happened (runs already imported are matched by their workout id).
   * now: Date, epoch ms or ISO string. null when now is not a valid time.
   */
  function healthImportSince(state, now) {
    const ms = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : typeof now === 'string' ? Date.parse(now) : NaN;
    if (!Number.isFinite(ms)) return null;
    const base = baseState(state);
    const last = isPlainObject(base.health) ? isoOrNull(base.health.lastImport) : null;
    const lastMs = last ? Date.parse(last) : NaN;
    const day = 86400000;
    const from = Number.isFinite(lastMs) && lastMs <= ms ? lastMs - HEALTH.overlapDays * day : ms - HEALTH.firstImportDays * day;
    return new Date(from).toISOString();
  }

  /**
   * restoreIgnoredHealth(state, ids?) -> { ok, state, removed, errors, undo }. Takes the given Apple
   * Health workout ids (or all of them) off the ignore list and resets lastImport, so the next import
   * reads the last 90 days again and may bring those runs back.
   */
  function restoreIgnoredHealth(state, ids) {
    const base = baseState(state);
    const ignored = ignoredHealthOf(base);
    const drop = Array.isArray(ids) ? new Set(ids.map(cleanHealthId).filter(id => id !== null)) : null;
    const keep = drop ? ignored.filter(id => !drop.has(id)) : [];
    const health = normalizeHealth(base.health);
    const patch = { ignoredHealthIds: keep };
    if (keep.length !== ignored.length) patch.health = Object.assign({}, health, { lastImport: null });
    return {
      ok: true, state: Object.assign({}, base, patch), removed: ignored.length - keep.length,
      errors: [], warnings: [], undo: { op: 'ignoredHealth', before: ignored, health }
    };
  }

  function plannedOf(state) {
    return Array.isArray(state.plannedWorkouts) ? state.plannedWorkouts.filter(isPlainObject) : [];
  }
  const byDateKey = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  /**
   * schedulePlanned(state, { date, templateId }, { today }?) -> { ok, state, planned, errors, undo }.
   * One library session per date: an existing entry for that date is replaced. With today given,
   * dates in the past are refused ('date-past'). templateId: a library id such as 'intervals400'.
   * Error codes: input-invalid, date-required, date-invalid, date-past, template-invalid.
   */
  function schedulePlanned(state, entry, options) {
    const base = baseState(state);
    if (!isPlainObject(entry)) return failure(base, ['input-invalid'], { planned: null });
    const errors = [];
    const today = todayOf(isPlainObject(options) ? options : { today: options });
    const date = typeof entry.date === 'string' ? entry.date.trim() : '';
    if (!date) errors.push('date-required');
    else if (!isDateKey(date)) errors.push('date-invalid');
    else if (today && date < today) errors.push('date-past');
    const templateId = cleanTemplateId(entry.templateId);
    if (templateId === null) errors.push('template-invalid');
    if (errors.length) return failure(base, errors, { planned: null });
    const list = plannedOf(base);
    const before = list.find(p => p.date === date) || null;
    const planned = { date, templateId };
    const plannedWorkouts = list.filter(p => p.date !== date).concat([planned]).sort(byDateKey);
    return { ok: true, state: Object.assign({}, base, { plannedWorkouts }), planned, errors: [], warnings: [], undo: { op: 'planned', date, before } };
  }

  /** unschedulePlanned(state, date) -> { ok, state, errors, undo }. Error: planned-not-found. */
  function unschedulePlanned(state, date) {
    const base = baseState(state);
    const list = plannedOf(base);
    const before = list.find(p => p.date === date);
    if (!before) return failure(base, ['planned-not-found']);
    return { ok: true, state: Object.assign({}, base, { plannedWorkouts: list.filter(p => p !== before) }), errors: [], warnings: [], undo: { op: 'planned', date, before } };
  }

  /**
   * logExport(state, { at, workoutId, format }) -> { ok, state, entry, errors }. Appends one export
   * record (at: ISO timestamp, workoutId <= 100 chars, format: 'fit' | 'apple' | 'zwo' | 'intervals' |
   * 'garmin' | 'text' | other lowercase code); only the newest 50 are kept. Error: export-invalid.
   */
  function logExport(state, entry) {
    const base = baseState(state);
    const clean = exportEntry(entry);
    if (!clean) return failure(base, ['export-invalid'], { entry: null });
    const log = Array.isArray(base.exportLog) ? base.exportLog.filter(isPlainObject) : [];
    const exportLog = log.concat([clean]);
    return { ok: true, state: Object.assign({}, base, { exportLog: exportLog.slice(Math.max(0, exportLog.length - EXPORT_LOG_MAX)) }), entry: clean, errors: [], warnings: [] };
  }

  /**
   * upsertRecovery(state, log, { today }?) -> { ok, state, log, errors, undo }.
   * log: { date, sleepHours?, fatigue?, soreness?, note?, readiness? 1..5, ill? bool, pain? bool,
   * restingHr? 30..120 }. Fields left undefined keep the value already logged for that date (a
   * check-in can be filled in several taps); null clears one. The stored log always has all nine keys.
   * Error codes: input-invalid, date-required, date-invalid, date-future, sleep-invalid,
   * fatigue-invalid, soreness-invalid, readiness-invalid, resting-hr-invalid, note-invalid,
   * note-too-long, recovery-empty.
   */
  function upsertRecovery(state, log, options) {
    const base = baseState(state);
    if (!isPlainObject(log)) return failure(base, ['input-invalid'], { log: null });
    const errors = [];
    const today = todayOf(isPlainObject(options) ? options : { today: options });
    const date = typeof log.date === 'string' ? log.date.trim() : '';
    if (!date) errors.push('date-required');
    else if (!isDateKey(date)) errors.push('date-invalid');
    else if (today && date > today) errors.push('date-future');
    const logs = Array.isArray(base.recoveryLogs) ? base.recoveryLogs.filter(isPlainObject) : [];
    const before = logs.find(item => item.date === date) || null;
    const next = Object.assign({ date, sleepHours: null, fatigue: null, soreness: null, note: '', readiness: null, ill: null, pain: null, restingHr: null }, before || {}, { date });
    const metric = (field, min, max, integer, code) => {
      if (!hasOwn(log, field) || log[field] === undefined) return;
      if (blank(log[field])) { next[field] = null; return; }
      const n = toNumber(log[field]);
      if (!(n >= min && n <= max) || (integer && !Number.isInteger(n))) { errors.push(code); return; }
      next[field] = integer ? n : roundTo(n, 2);
    };
    metric('sleepHours', 0, LIMITS.maxSleepHours, false, 'sleep-invalid');
    metric('fatigue', 1, 10, true, 'fatigue-invalid');
    metric('soreness', 0, 10, true, 'soreness-invalid');
    metric('readiness', 1, 5, true, 'readiness-invalid');
    metric('restingHr', 30, 120, true, 'resting-hr-invalid');
    for (const field of ['ill', 'pain']) {
      if (!hasOwn(log, field) || log[field] === undefined) continue;
      if (log[field] === null || typeof log[field] === 'boolean') next[field] = log[field];
      else if (errors.indexOf('readiness-invalid') < 0) errors.push('readiness-invalid');
    }
    if (hasOwn(log, 'note') && log.note !== undefined) {
      if (log.note === null) next.note = '';
      else if (typeof log.note !== 'string') errors.push('note-invalid');
      else {
        next.note = log.note.normalize('NFC').trim();
        if (charLength(next.note) > LIMITS.maxNote) errors.push('note-too-long');
      }
    }
    if (!errors.length && next.sleepHours === null && next.fatigue === null && next.soreness === null && !next.note &&
      next.readiness === null && next.restingHr === null && next.ill === null && next.pain === null) errors.push('recovery-empty');
    if (errors.length) return failure(base, errors, { log: null });
    const recoveryLogs = logs.filter(item => item.date !== date).concat([next]).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return { ok: true, state: Object.assign({}, base, { recoveryLogs }), log: next, errors: [], warnings: [], undo: { op: 'recovery', date, before } };
  }

  /** deleteRecovery(state, date) -> { ok, state, errors, undo }. */
  function deleteRecovery(state, date) {
    const base = baseState(state);
    const logs = Array.isArray(base.recoveryLogs) ? base.recoveryLogs.filter(isPlainObject) : [];
    const before = logs.find(item => item.date === date);
    if (!before) return failure(base, ['recovery-not-found']);
    return { ok: true, state: Object.assign({}, base, { recoveryLogs: logs.filter(item => item !== before) }), errors: [], warnings: [], undo: { op: 'recovery', date, before } };
  }

  /**
   * setProfile(state, patch) -> { ok, state, profile, errors, undo }. All-or-nothing.
   * name <= 40 characters (trimmed), goalDistanceKm 1..100 (number or '21,1'), targetSeconds
   * 60..172800 / 'mm:ss' / 'h:mm:ss' or null, days 1..7 ints 0..6 (deduplicated, sorted),
   * onboarded boolean, goalType 'race' | 'fitness' (a fitness goal has no race date), raceDate
   * 'YYYY-MM-DD' or null (with today given: not in the past), birthYear 1900..(year of today - 10)
   * or null. Unknown patch keys are ignored. setProfile(state, patch, { today }?).
   * Error codes: input-invalid, name-invalid, name-too-long, goal-distance-invalid,
   * target-invalid, days-invalid, onboarded-invalid, goal-type-invalid, race-date-invalid,
   * race-date-past, birth-year-invalid.
   */
  function setProfile(state, patch, options) {
    const base = baseState(state);
    const current = isPlainObject(base.profile) ? Object.assign({}, base.profile) : DEFAULT_STATE().profile;
    for (const [key, value] of [['goalType', 'race'], ['raceDate', null], ['birthYear', null]]) if (!hasOwn(current, key)) current[key] = value;
    const today = todayOf(isPlainObject(options) ? options : { today: options });
    if (!isPlainObject(patch)) return failure(base, ['input-invalid'], { profile: current });
    const errors = [];
    const next = Object.assign({}, current);
    if (hasOwn(patch, 'name')) {
      if (patch.name === null) next.name = '';
      else if (typeof patch.name !== 'string') errors.push('name-invalid');
      else {
        next.name = cleanName(patch.name);
        if (charLength(next.name) > LIMITS.maxProfileName) errors.push('name-too-long');
      }
    }
    if (hasOwn(patch, 'goalDistanceKm')) {
      const n = toNumber(patch.goalDistanceKm);
      if (n >= LIMITS.minGoalKm && n <= LIMITS.maxGoalKm) next.goalDistanceKm = roundTo(n, 3); else errors.push('goal-distance-invalid');
    }
    if (hasOwn(patch, 'targetSeconds')) {
      if (blank(patch.targetSeconds)) next.targetSeconds = null;
      else {
        const seconds = targetFrom(patch.targetSeconds);
        if (seconds === null) errors.push('target-invalid'); else next.targetSeconds = seconds;
      }
    }
    if (hasOwn(patch, 'days')) {
      const days = daysFrom(patch.days);
      if (days === null) errors.push('days-invalid'); else next.days = days;
    }
    if (hasOwn(patch, 'onboarded')) {
      if (typeof patch.onboarded !== 'boolean') errors.push('onboarded-invalid'); else next.onboarded = patch.onboarded;
    }
    if (hasOwn(patch, 'goalType')) {
      if (GOAL_TYPES.indexOf(patch.goalType) < 0) errors.push('goal-type-invalid'); else next.goalType = patch.goalType;
    }
    if (hasOwn(patch, 'raceDate')) {
      if (blank(patch.raceDate)) next.raceDate = null;
      else if (typeof patch.raceDate !== 'string' || !isDateKey(patch.raceDate.trim())) errors.push('race-date-invalid');
      else if (today && patch.raceDate.trim() < today) errors.push('race-date-past');
      else next.raceDate = patch.raceDate.trim();
    }
    if (hasOwn(patch, 'birthYear')) {
      if (blank(patch.birthYear)) next.birthYear = null;
      else {
        const n = toNumber(patch.birthYear);
        const max = today ? Number(today.slice(0, 4)) - 10 : 2100;
        if (Number.isInteger(n) && n >= 1900 && n <= max) next.birthYear = n; else errors.push('birth-year-invalid');
      }
    }
    // A fitness goal (Kondice) has no race date; its target time may stay (the planner ignores it).
    if (next.goalType === 'fitness') next.raceDate = null;
    if (errors.length) return failure(base, errors, { profile: current });
    return { ok: true, state: Object.assign({}, base, { profile: next }), profile: next, errors: [], warnings: [], undo: { op: 'profile', before: current } };
  }

  // ---------------------------------------------------------------- plan engine helpers (v3)
  // Each returns { ok, state, errors, warnings, undo } like the other helpers; the undo token
  // { op: 'training', before } restores the whole previous training subtree.

  function trainingOf(state) {
    return isPlainObject(state.training) ? normalizeTraining(state.training, null) : DEFAULT_TRAINING();
  }
  function withTraining(base, before, training, extra) {
    return Object.assign({ ok: true, state: Object.assign({}, base, { training }), errors: [], warnings: [], undo: { op: 'training', before } }, extra || {});
  }
  const optionsOf = options => (isPlainObject(options) ? options : { today: options });

  const INTAKE_FRESH_DAYS = 30;
  /** The day the declared weeklyKm / longestKm was true: its own date, else the day of the whole answer; or null. */
  function intakeDate(intake, field) {
    if (!isPlainObject(intake) || blank(intake[field])) return null;
    const at = filled(intake[field + 'At']) ? intake[field + 'At'] : intake.at;
    return isDateKey(at) ? at : null;
  }
  /**
   * freshIntake(intake, today) -> the intake with weeklyKm / longestKm older than 30 days (or from the
   * future) taken out: what the plan engine may build on. The same object when nothing is too old.
   */
  function freshIntake(intake, today) {
    if (!isPlainObject(intake) || !isDateKey(today)) return intake;
    let out = intake;
    const dayOf = key => Date.parse(key + 'T00:00:00Z') / 86400000;
    for (const field of ['weeklyKm', 'longestKm']) {
      if (blank(intake[field])) continue;
      const at = intakeDate(intake, field);
      const age = at !== null ? dayOf(today) - dayOf(at) : null;
      if (age !== null && age >= 0 && age <= INTAKE_FRESH_DAYS) continue;
      out = Object.assign({}, out, { [field]: null });
      delete out[field + 'At'];
    }
    return out;
  }

  /**
   * setIntake(state, patch, { today }) -> result with intake. patch: { level 'runner'|'beginner',
   * weeklyKm 0..300, longestKm 0..100, weeklyHours 'lt5'|'5to8'|'gt8', injury bool, singles bool } (null
   * clears a field, missing fields stay; singles is stored only once given and is true only with
   * weeklyHours '5to8'); `at` becomes today. weeklyKmAt / longestKmAt (stored only when it is not `at`):
   * the day the value was true - the patch's own date (never after today), else today for a changed value
   * and the old date for a repeated or untouched one. Errors: input-invalid, today-invalid, intake-invalid.
   */
  function setIntake(state, patch, options) {
    const base = baseState(state);
    if (!isPlainObject(patch)) return failure(base, ['input-invalid']);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const before = trainingOf(base);
    const intake = Object.assign({}, before.intake);
    const checks = {
      level: v => (LEVELS.indexOf(v) >= 0 ? v : undefined),
      weeklyKm: v => { const n = toNumber(v); return Number.isFinite(n) && n >= 0 && n <= 300 ? roundTo(n, 1) : undefined; },
      longestKm: v => { const n = toNumber(v); return Number.isFinite(n) && n >= 0 && n <= 100 ? roundTo(n, 2) : undefined; },
      weeklyHours: v => (WEEKLY_HOURS.indexOf(v) >= 0 ? v : undefined),
      injury: v => (typeof v === 'boolean' ? v : undefined),
      singles: v => (typeof v === 'boolean' ? v : undefined)
    };
    let bad = false;
    for (const field of Object.keys(checks)) {
      if (!hasOwn(patch, field) || patch[field] === undefined) continue;
      if (blank(patch[field])) { intake[field] = null; continue; }
      const clean = checks[field](patch[field]);
      if (clean === undefined) bad = true; else intake[field] = clean;
    }
    for (const field of ['weeklyKm', 'longestKm']) {
      const key = field + 'At';
      const given = hasOwn(patch, key) && filled(patch[key]) ? patch[key] : null;
      if (given !== null && !isDateKey(given)) bad = true;
      let at = today;
      if (given !== null && isDateKey(given)) at = given > today ? today : given;
      else if (intake[field] === before.intake[field]) at = intakeDate(before.intake, field) || today;
      if (intake[field] === null || at === today) delete intake[key]; else intake[key] = at;
    }
    if (bad) return failure(base, ['intake-invalid']);
    if (intake.singles === null) delete intake.singles;
    else if (hasOwn(intake, 'singles')) intake.singles = intake.singles && intake.weeklyHours === '5to8';
    intake.at = today;
    return withTraining(base, before, Object.assign({}, before, { intake }), { intake });
  }

  /**
   * recordScreening(state, { answers: [bool x 7] }, { today }) -> result with screening. The VEYVO
   * health questions (docs/plan-engine.md §8): cleared = every answer false; stored with version 1
   * and at = today. Other answers than before take back doctorConfirmedAt. Errors: input-invalid,
   * today-invalid, screening-invalid.
   */
  function recordScreening(state, input, options) {
    const base = baseState(state);
    if (!isPlainObject(input)) return failure(base, ['input-invalid']);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const screening = normalizeScreening({ version: SCREENING.version, at: today, answers: input.answers });
    if (!screening) return failure(base, ['screening-invalid']);
    const before = trainingOf(base);
    const safety = Object.assign({}, before.safety, { screening });
    if (!before.safety.screening || !deepEqual(before.safety.screening.answers, screening.answers)) delete safety.doctorConfirmedAt;
    return withTraining(base, before, Object.assign({}, before, { safety }), { screening });
  }

  /** recordFirstMarathonAdvice(state, { today }) -> result: safety.firstMarathonAdvice = today. Error: today-invalid. */
  function recordFirstMarathonAdvice(state, options) {
    const base = baseState(state);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const before = trainingOf(base);
    const safety = Object.assign({}, before.safety, { firstMarathonAdvice: today });
    return withTraining(base, before, Object.assign({}, before, { safety }));
  }

  function confirmationsOf(safety) {
    const out = {};
    for (const field of ['painClearedAt', 'doctorConfirmedAt']) if (safety[field]) out[field] = safety[field];
    return out;
  }

  /**
   * confirmSafety(state, 'pain' | 'doctor', { today }) -> result: safety.painClearedAt (the runner says the pain is
   * gone) or safety.doctorConfirmedAt (a doctor cleared the runner) = today. Errors: today-invalid, input-invalid.
   */
  function confirmSafety(state, what, options) {
    const base = baseState(state);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const field = what === 'pain' ? 'painClearedAt' : what === 'doctor' ? 'doctorConfirmedAt' : null;
    if (!field) return failure(base, ['input-invalid']);
    const before = trainingOf(base);
    return withTraining(base, before, Object.assign({}, before, { safety: Object.assign({}, before.safety, { [field]: today }) }));
  }

  /** History entry for a plan that ends today (finished once its last week is over). */
  function historyEntryOf(plan, today, attempted) {
    const lastSunday = addDaysKey(plan.weeks[plan.weeks.length - 1].start, 6);
    const finished = plan.goal.type === 'race' && today > lastSunday;
    const end = finished ? lastSunday : (today < plan.startDate ? plan.startDate : today);
    const entry = { id: plan.id, goal: plan.goal, startDate: plan.startDate, endDate: end, status: finished ? 'finished' : 'archived' };
    // its test day: a run on it may have been the all-out test, so the next plan waits with another one (§14.13)
    if (plan.test) entry.test = { kind: plan.test.kind, sessionId: plan.test.sessionId };
    const remembered = [attempted, plan.inputs && plan.inputs.attempted].filter(isDateKey).sort().pop();
    if (remembered) entry.attempted = remembered;
    return entry;
  }
  /** attempted: the day a run on a test day is remembered by (VeyvoPlanner, docs/plan-engine.md §14.17); else what the plan's inputs remember. */
  function archiveInto(training, today, attempted) {
    if (!training.plan) return training.history;
    const history = training.history.filter(e => e.id !== training.plan.id).concat([historyEntryOf(training.plan, today, attempted)]);
    return history.slice(Math.max(0, history.length - TRAINING_LIMITS.history));
  }

  /**
   * The intake with the "singles" choice of a plan (plan.inputs.singles is the live switch; the intake
   * keeps it for the next plan). Unchanged when both agree.
   */
  function intakeOf(training, plan) {
    const singles = !!(plan && plan.inputs.singles && training.intake.weeklyHours === '5to8');
    return singles === (training.intake.singles === true) ? training.intake : Object.assign({}, training.intake, { singles });
  }

  /**
   * startPlan(state, plan, { today }) -> result with plan. plan: the skeleton VeyvoPlanner.generate
   * returns (shape checked like a stored plan, docs/plan-engine.md §7.2); it becomes the active plan
   * and a previous plan moves into history. Its id is made unique ('<id>-2', ...) when the active plan or
   * the history already uses it. Errors: today-invalid, plan-invalid.
   */
  function startPlan(state, plan, options) {
    const base = baseState(state);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const checked = normalizePlanRecord(isPlainObject(plan) ? Object.assign({}, plan, { status: 'active' }) : plan);
    if (!checked.plan) return failure(base, ['plan-invalid'], { reason: checked.reason });
    const before = trainingOf(base);
    // VeyvoPlanner ids are 'pl-<day>-<goal>': a plan remade the same day for the same goal gets '-2', '-3', ...
    const taken = new Set(before.history.map(e => e.id).concat(before.plan ? [before.plan.id] : []));
    if (taken.has(checked.plan.id)) {
      const stem = checked.plan.id.slice(0, 72);
      let n = 2;
      while (taken.has(stem + '-' + n)) n += 1;
      checked.plan.id = stem + '-' + n;
    }
    const history = archiveInto(before, today);
    // choices for days ahead (move, skip, shorten, ...) belong to the plan being replaced
    const overrides = before.overrides.filter(o => o.date < today && !(o.to >= today));
    return withTraining(base, before, Object.assign({}, before, { intake: intakeOf(before, checked.plan), plan: checked.plan, history, overrides }), { plan: checked.plan });
  }

  /**
   * updatePlan(state, plan, { today, dismiss? }) -> result with plan. Saves a changed version of the active
   * plan in place (VeyvoPlanner.applyProposal: same id and startDate, so no history entry); dismiss is a proposal
   * key that is not offered again. When the plan's running days changed (one more run a week) the profile follows,
   * and the undo token takes both back. Errors: today-invalid, plan-not-found, plan-invalid.
   */
  function updatePlan(state, plan, options) {
    const base = baseState(state);
    const o = optionsOf(options);
    const today = todayOf(o);
    if (!today) return failure(base, ['today-invalid']);
    const before = trainingOf(base);
    if (!before.plan) return failure(base, ['plan-not-found']);
    const checked = normalizePlanRecord(plan);
    if (!checked.plan) return failure(base, ['plan-invalid'], { reason: checked.reason });
    if (checked.plan.id !== before.plan.id || checked.plan.startDate !== before.plan.startDate) return failure(base, ['plan-invalid'], { reason: 'other-plan' });
    const training = Object.assign({}, before, { plan: checked.plan });
    if (o.dismiss !== undefined && o.dismiss !== null) {
      const entry = normalizeDismissed({ key: o.dismiss, at: today });
      if (entry) training.dismissed = before.dismissed.filter(d => d.key !== entry.key).concat([entry]).slice(-TRAINING_LIMITS.dismissed);
    }
    const result = withTraining(base, before, training, { plan: checked.plan });
    const days = checked.plan.inputs.days, had = before.plan.inputs.days;
    if (!days.length || String(days) === String(had)) return result;
    const set = setProfile(result.state, { days }, { today });
    if (!set.ok) return failure(base, set.errors);
    return Object.assign(result, { state: set.state, undo: { op: 'batch', steps: [result.undo, set.undo] } });
  }

  /** archivePlan(state, { today, attempted? }) -> result (attempted: the day of a run that may have been the plan's test): the active plan moves into history. Errors: today-invalid, plan-not-found. */
  function archivePlan(state, options) {
    const base = baseState(state);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const before = trainingOf(base);
    if (!before.plan) return failure(base, ['plan-not-found']);
    return withTraining(base, before, Object.assign({}, before, { intake: intakeOf(before, before.plan), plan: null, history: archiveInto(before, today, optionsOf(options).attempted) }));
  }

  /**
   * acceptFitness(state, { score, source, runIds, fromMeters?, weeklyKm? }, { today }) -> result with entry.
   * Appends an accepted fitness score (rounded to 0.01) dated today; fromScore is the score it replaces.
   * fromMeters / weeklyKm (from Proposal.action) keep the basis of its paces. source 'revert' without a
   * score goes back to the score, and the basis, before the last accepted one.
   * Errors: input-invalid, today-invalid, fitness-invalid.
   */
  function acceptFitness(state, input, options) {
    const base = baseState(state);
    if (!isPlainObject(input)) return failure(base, ['input-invalid']);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const before = trainingOf(base);
    const list = before.fitness;
    const last = list.length ? list[list.length - 1] : null;
    let score = input.score, basis = input;
    if (input.source === 'revert' && blank(score)) {
      const back = list.length >= 2 ? list[list.length - 2] : null;
      score = back ? back.score : (last && last.fromScore !== null ? last.fromScore : undefined);
      basis = back || {};
    }
    const runIds = input.runIds === undefined || input.runIds === null ? [] : input.runIds;
    if (!Array.isArray(runIds) || !runIds.every(id => typeof id === 'string')) return failure(base, ['fitness-invalid']);
    const entry = normalizeFitnessEntry({ at: today, score: typeof score === 'number' ? score : toNumber(score), source: input.source, runIds, fromScore: last ? last.score : null, fromMeters: basis.fromMeters, weeklyKm: basis.weeklyKm });
    if (!entry || entry.score < 10) return failure(base, ['fitness-invalid']);
    const fitness = list.concat([entry]).map((e, i) => ({ e, i })).sort((a, b) => (a.e.at < b.e.at ? -1 : a.e.at > b.e.at ? 1 : a.i - b.i)).map(x => x.e);
    return withTraining(base, before, Object.assign({}, before, { fitness: fitness.slice(Math.max(0, fitness.length - TRAINING_LIMITS.fitness)) }), { entry });
  }

  /** declineProposal(state, key, { today }) -> result: the proposal key is not offered again. Errors: today-invalid, proposal-invalid. */
  function declineProposal(state, key, options) {
    const base = baseState(state);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const entry = normalizeDismissed({ key, at: today });
    if (!entry) return failure(base, ['proposal-invalid']);
    const before = trainingOf(base);
    const dismissed = before.dismissed.filter(d => d.key !== entry.key).concat([entry]);
    return withTraining(base, before, Object.assign({}, before, { dismissed: dismissed.slice(Math.max(0, dismissed.length - TRAINING_LIMITS.dismissed)) }));
  }

  /**
   * addOverride(state, { date, kind, to?, reason? }, { today }) -> result with override. One override
   * per date and kind (a new one replaces it); kind 'move' needs a different `to` date; at = today.
   * Errors: input-invalid, today-invalid, override-invalid.
   */
  function addOverride(state, input, options) {
    const base = baseState(state);
    if (!isPlainObject(input)) return failure(base, ['input-invalid']);
    const today = todayOf(optionsOf(options));
    if (!today) return failure(base, ['today-invalid']);
    const raw = { date: input.date, kind: input.kind, at: today };
    if (input.to !== undefined && input.to !== null) raw.to = input.to;
    if (input.reason !== undefined && input.reason !== null) raw.reason = input.reason;
    const override = normalizeOverride(raw);
    if (!override) return failure(base, ['override-invalid']);
    const before = trainingOf(base);
    const overrides = before.overrides.filter(o => !(o.date === override.date && o.kind === override.kind)).concat([override]);
    return withTraining(base, before, Object.assign({}, before, { overrides: overrides.slice(Math.max(0, overrides.length - TRAINING_LIMITS.overrides)) }), { override });
  }

  /** removeOverride(state, date, kind?) -> result (every override of that date when kind is left out). Error: override-not-found. */
  function removeOverride(state, date, kind) {
    const base = baseState(state);
    const before = trainingOf(base);
    const match = o => o.date === date && (kind === undefined || kind === null || o.kind === kind);
    if (!before.overrides.some(match)) return failure(base, ['override-not-found']);
    return withTraining(base, before, Object.assign({}, before, { overrides: before.overrides.filter(o => !match(o)) }));
  }

  /**
   * freezePrediction(state, entry) -> { ok, state, entry, added, errors }. Stores a frozen
   * prediction (VeyvoFitness.freezeRecord) once: an entry with the same id already there leaves the
   * state unchanged (added: false). Bookkeeping, no undo. Error: prediction-invalid.
   */
  function freezePrediction(state, entry) {
    const base = baseState(state);
    const clean = normalizePrediction(entry);
    if (!clean) return failure(base, ['prediction-invalid'], { entry: null, added: false });
    const training = trainingOf(base);
    const existing = training.predictions.find(p => p.id === clean.id);
    if (existing) return { ok: true, state: base, entry: existing, added: false, errors: [], warnings: [], undo: null };
    const predictions = training.predictions.concat([clean]);
    const next = Object.assign({}, training, { predictions: predictions.slice(Math.max(0, predictions.length - TRAINING_LIMITS.predictions)) });
    return { ok: true, state: Object.assign({}, base, { training: next }), entry: clean, added: true, errors: [], warnings: [], undo: null };
  }

  /**
   * attachPredictionResult(state, id, { runId, seconds, residual, course, allOut } | null) -> { ok, state,
   * entry, changed, errors }. Records the race result of a frozen prediction, replaces it when the run
   * changed, or clears it (null: the run is gone); the same result again changes nothing. Bookkeeping,
   * no undo. Error: prediction-invalid.
   */
  function attachPredictionResult(state, id, result) {
    const base = baseState(state);
    const training = trainingOf(base);
    const index = training.predictions.findIndex(p => p.id === id);
    const clean = result === null ? null : normalizePredictionResult(result);
    if (index < 0 || clean === undefined) return failure(base, ['prediction-invalid'], { entry: null, changed: false });
    const current = training.predictions[index];
    if (deepEqual(current.result, clean)) return { ok: true, state: base, entry: current, changed: false, errors: [], warnings: [], undo: null };
    const entry = Object.assign({}, current, { result: clean });
    const predictions = training.predictions.map((p, i) => (i === index ? entry : p));
    return { ok: true, state: Object.assign({}, base, { training: Object.assign({}, training, { predictions }) }), entry, changed: true, errors: [], warnings: [], undo: null };
  }

  /**
   * applyUndo(state, undo) -> { ok, state, errors }. Reverts a token from addRun, updateRun,
   * deleteRun, upsertRecovery, deleteRecovery, setProfile, schedulePlanned, unschedulePlanned,
   * restoreIgnoredStrava, restoreIgnoredHealth or a plan-engine helper (op 'training': the whole
   * previous training subtree) on the current state. { op: 'batch', steps: [tokens] } reverts several
   * tokens of one action, last first (all or nothing); anything else changed since stays.
   */
  function applyUndo(state, undo) {
    const base = baseState(state);
    if (!isPlainObject(undo)) return failure(base, ['undo-invalid']);
    const runs = runsOf(base);
    if (undo.op === 'add' && typeof undo.runId === 'string') {
      return { ok: true, state: Object.assign({}, base, { runHistory: runs.filter(run => run.id !== undo.runId) }), errors: [] };
    }
    if ((undo.op === 'delete' && isPlainObject(undo.run)) || (undo.op === 'update' && isPlainObject(undo.before))) {
      const run = undo.op === 'delete' ? undo.run : undo.before;
      const others = runs.filter(r => r.id !== run.id);
      const patch = { runHistory: sortRuns(others.concat([run])) };
      if (undo.op === 'delete' && Array.isArray(undo.ignoredBefore)) patch.ignoredStravaIds = undo.ignoredBefore.slice();
      if (undo.op === 'delete' && Array.isArray(undo.ignoredHealthBefore)) patch.ignoredHealthIds = undo.ignoredHealthBefore.slice();
      return { ok: true, state: Object.assign({}, base, patch), errors: [] };
    }
    if (undo.op === 'ignored' && Array.isArray(undo.before)) {
      return { ok: true, state: Object.assign({}, base, { ignoredStravaIds: undo.before.slice() }), errors: [] };
    }
    if (undo.op === 'ignoredHealth' && Array.isArray(undo.before)) {
      const patch = { ignoredHealthIds: undo.before.slice() };
      if (isPlainObject(undo.health)) patch.health = normalizeHealth(undo.health);
      return { ok: true, state: Object.assign({}, base, patch), errors: [] };
    }
    if (undo.op === 'planned' && typeof undo.date === 'string') {
      const list = plannedOf(base).filter(p => p.date !== undo.date);
      if (isPlainObject(undo.before)) list.push(undo.before);
      return { ok: true, state: Object.assign({}, base, { plannedWorkouts: list.sort(byDateKey) }), errors: [] };
    }
    if (undo.op === 'recovery' && typeof undo.date === 'string') {
      const logs = (Array.isArray(base.recoveryLogs) ? base.recoveryLogs.filter(isPlainObject) : []).filter(log => log.date !== undo.date);
      if (isPlainObject(undo.before)) logs.push(undo.before);
      logs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      return { ok: true, state: Object.assign({}, base, { recoveryLogs: logs }), errors: [] };
    }
    if (undo.op === 'profile' && isPlainObject(undo.before)) {
      return { ok: true, state: Object.assign({}, base, { profile: undo.before }), errors: [] };
    }
    if (undo.op === 'training' && isPlainObject(undo.before)) {
      return { ok: true, state: Object.assign({}, base, { training: cloneJson(undo.before) }), errors: [] };
    }
    if (undo.op === 'batch' && Array.isArray(undo.steps)) {
      let next = base;
      for (const step of undo.steps.slice().reverse()) {
        if (!isPlainObject(step) || step.op === 'batch') return failure(base, ['undo-invalid']);
        const r = applyUndo(next, step);
        if (!r.ok) return failure(base, r.errors);
        next = r.state;
      }
      return { ok: true, state: next, errors: [] };
    }
    return failure(base, ['undo-invalid']);
  }

  // ---------------------------------------------------------------- texts (cs + en)

  const MESSAGES = {
    cs: {
      error: {
        'input-invalid': 'Záznam není platný.',
        'today-invalid': 'Chybí dnešní datum pro kontrolu.',
        'date-required': 'Zadej datum.',
        'date-invalid': 'Datum není platné.',
        'date-future': 'Datum nemůže být v budoucnosti.',
        'start-time-invalid': 'Čas startu zadej jako HH:MM, např. 07:30.',
        'type-invalid': 'Vyber typ běhu.',
        'distance-required': 'Zadej vzdálenost.',
        'distance-invalid': 'Vzdálenost zadej jako číslo, např. 5,2.',
        'distance-range': 'Vzdálenost musí být větší než 0 a nejvýš 300 km.',
        'duration-required': 'Zadej čas běhu.',
        'duration-invalid': 'Čas zadej jako mm:ss nebo h:mm:ss.',
        'duration-range': 'Čas musí být delší než 0 a nejvýš 48 hodin.',
        'effort-invalid': 'Náročnost vyber na stupnici 1–10.',
        'note-invalid': 'Poznámka musí být text.',
        'note-too-long': 'Poznámka může mít nejvýš 1000 znaků.',
        'run-name-invalid': 'Název běhu musí být text.',
        'run-name-too-long': 'Název běhu může mít nejvýš 200 znaků.',
        'run-not-found': 'Běh se nepodařilo najít.',
        'name-invalid': 'Jméno musí být text.',
        'name-too-long': 'Jméno může mít nejvýš 40 znaků.',
        'goal-distance-invalid': 'Cílová vzdálenost musí být 1–100 km.',
        'target-invalid': 'Cílový čas musí být mezi 1:00 a 48:00:00.',
        'days-invalid': 'Vyber 1 až 7 běžeckých dnů.',
        'onboarded-invalid': 'Stav úvodního nastavení není platný.',
        'sleep-invalid': 'Spánek zadej v rozmezí 0–24 hodin.',
        'fatigue-invalid': 'Únavu vyber na stupnici 1–10.',
        'soreness-invalid': 'Bolest svalů vyber na stupnici 0–10.',
        'recovery-empty': 'Vyplň aspoň jednu hodnotu.',
        'recovery-not-found': 'Záznam regenerace se nepodařilo najít.',
        'undo-invalid': 'Tuto akci už nejde vrátit.',
        'date-past': 'Datum nemůže být v minulosti.',
        'template-invalid': 'Vyber trénink z knihovny.',
        'planned-not-found': 'Naplánovaný trénink se nepodařilo najít.',
        'export-invalid': 'Záznam o exportu není platný.',
        'state-invalid': 'Data nejsou platná.',
        'serialize-failed': 'Data se nepodařilo připravit k uložení.',
        'storage-full': 'Úložiště je plné, změny se neuložily.',
        'storage-write-failed': 'Změny se nepodařilo uložit.',
        'backup-invalid': 'Záloha není platná.',
        'not-text': 'Soubor se nepodařilo přečíst jako text.',
        empty: 'Soubor je prázdný.',
        'too-large': 'Soubor je příliš velký.',
        'json-invalid': 'Soubor je poškozený, nejde o platnou zálohu VEYVO.',
        'not-backup': 'Soubor není záloha VEYVO.',
        'wrong-app': 'Soubor není záloha VEYVO.',
        'wrong-kind': 'Soubor není záloha VEYVO.',
        'schema-invalid': 'Verze zálohy není platná.',
        'schema-newer': 'Záloha je z novější verze VEYVO. Nejdřív aktualizuj aplikaci.',
        'goal-type-invalid': 'Vyber cíl: závod, nebo kondici.',
        'race-date-invalid': 'Datum závodu není platné.',
        'race-date-past': 'Datum závodu nemůže být v minulosti.',
        'birth-year-invalid': 'Rok narození zadej jako čtyřmístné číslo, např. 1990.',
        'intake-invalid': 'Údaje o běhání nejsou platné.',
        'screening-invalid': 'Odpověz na všech 7 zdravotních otázek.',
        'plan-invalid': 'Plán se nepodařilo uložit, protože není platný.',
        'plan-not-found': 'Žádný aktivní plán tu není.',
        'planner-missing': 'Plán teď nejde vytvořit. Restartuj aplikaci a zkus to znovu.',
        'planner-failed': 'Plán se nepodařilo sestavit.',
        'test-date-invalid': 'Den testu musí být v nabízených dnech.',
        'test-too-short': 'Běh je kratší než 5 km, test z něj nejde spočítat.',
        'test-time-required': 'Zadej čas samotných 5 km.',
        'test-time-invalid': 'Tenhle čas k celému běhu nesedí. Zadej čas samotných 5 km.',
        'test-date-blocked': 'Test nemůže být do 2 dnů po tvrdém tréninku. Vyber jiný den.',
        'fitness-invalid': 'Skóre kondice není platné.',
        'proposal-invalid': 'Návrh se nepodařilo najít.',
        'override-invalid': 'Změnu tréninku se nepodařilo uložit.',
        'override-not-found': 'Změnu tréninku se nepodařilo najít.',
        'prediction-invalid': 'Odhad času není platný.',
        'feel-invalid': 'Vyber, jak trénink šel.',
        'completion-invalid': 'Vyber, jestli jsi odběhl celý trénink.',
        'pain-invalid': 'Místo bolesti nebo její sílu vyber ze seznamu.',
        'course-invalid': 'Vyber náročnost trati.',
        'all-out-invalid': 'Vyber, jestli to byl běh naplno.',
        'plan-session-invalid': 'Trénink z plánu se nepodařilo najít.',
        'hr-invalid': 'Tep zadej v rozmezí 1–300; průměr nesmí být vyšší než maximum.',
        'readiness-invalid': 'Odpověz Ano nebo Ne a zotavení vyber na stupnici 1–5.',
        'resting-hr-invalid': 'Ranní tep zadej v rozmezí 30–120.'
      },
      notice: {
        painCleared: 'Zapsáno: bolest je pryč. Plán začne zlehka.', doctorConfirmed: 'Zapsáno: lékař ti trénink povolil.',
        testConfirmed: 'Běh je zapsaný jako test.', testRejected: 'Dobře, test to nebyl.', testMissed: 'Dobře, test v ten den neproběhl. Plán najde nový den.',
        runsDropped: { one: '{n} běh se nepodařilo načíst.', few: '{n} běhy se nepodařilo načíst.', many: '{n} běhu se nepodařilo načíst.', other: '{n} běhů se nepodařilo načíst.' },
        runsAdded: { one: 'Přidán {n} běh.', few: 'Přidány {n} běhy.', many: 'Přidáno {n} běhu.', other: 'Přidáno {n} běhů.' },
        runsUpdated: { one: 'Doplněn {n} běh.', few: 'Doplněny {n} běhy.', many: 'Doplněno {n} běhu.', other: 'Doplněno {n} běhů.' },
        runsUnchanged: { one: '{n} běh už byl uložený.', few: '{n} běhy už byly uložené.', many: '{n} běhu už bylo uloženo.', other: '{n} běhů už bylo uloženo.' },
        runsMerged: { one: '{n} běh ze Stravy byl spojen s ručním zápisem.', few: '{n} běhy ze Stravy byly spojeny s ručními zápisy.', many: '{n} běhu ze Stravy bylo spojeno s ručními zápisy.', other: '{n} běhů ze Stravy bylo spojeno s ručními zápisy.' },
        corrupt: 'Uložená data byla poškozená. Jejich kopie zůstala uschovaná a VEYVO začíná nanovo.',
        corruptCopyFailed: 'Uložená data byla poškozená a jejich kopii se nepodařilo uschovat.',
        storageReadFailed: 'Uložená data nejdou přečíst. Změny se nemusí uložit.',
        trainingRestored: 'Plán a údaje o tréninku se vrátily z doby, než se data otevřela ve starší verzi VEYVO.',
        migrationBackupFailed: 'Kopii dat z předchozí verze se nepodařilo uschovat. Stáhni si zálohu v Nastavení.',
        copiesDropped: 'Úložiště je plné, proto VEYVO smazalo kopii dat z předchozí verze. Stáhni si zálohu v Nastavení.',
        migrated: 'Data z předchozí verze VEYVO byla převedena.',
        legacyKept: 'Starší data AI trenéra (chat, týdenní plány) se už nezobrazují, ale zůstávají v zálohách.',
        schemaNewer: 'Data pocházejí z novější verze VEYVO. Některé údaje se nemusí zobrazit.',
        duplicateSuspected: 'Podobný běh ze stejného dne už je zapsaný.',
        paceImplausible: 'Tempo vychází rychlejší než 2:00/km. Zkontroluj čas.',
        runSaved: 'Běh uložen.',
        runUpdated: 'Běh upraven.',
        runDeleted: 'Běh smazán.',
        runDeletedStrava: 'Běh smazán. Strava ho znovu nenačte.',
        stravaRestored: { one: '{n} smazaný běh ze Stravy se může znovu načíst.', few: '{n} smazané běhy ze Stravy se mohou znovu načíst.', many: '{n} smazaného běhu ze Stravy se může znovu načíst.', other: '{n} smazaných běhů ze Stravy se může znovu načíst.' },
        runDeletedHealth: 'Běh smazán. Z Apple Zdraví se znovu nenačte.',
        healthRestored: { one: '{n} smazaný běh z Apple Zdraví se může znovu načíst.', few: '{n} smazané běhy z Apple Zdraví se mohou znovu načíst.', many: '{n} smazaného běhu z Apple Zdraví se může znovu načíst.', other: '{n} smazaných běhů z Apple Zdraví se může znovu načíst.' },
        plannedSaved: 'Trénink naplánován.',
        plannedRemoved: 'Naplánovaný trénink odebrán.',
        recoverySaved: 'Regenerace uložena.',
        profileSaved: 'Profil uložen.',
        backupRestored: 'Záloha obnovena.',
        planCreated: 'Plán je vytvořený.',
        planArchived: 'Plán je ukončený.',
        pacesUpdated: 'Nová tempa platí.',
        pacesReverted: 'Platí zase předchozí tempa.',
        planUpdated: 'Plán je upravený.',
        planRealigned: 'Plán teď vychází z toho, co je opravdu odběháno.',
        planRebased: 'Plán podle tvých běhů navýšen: počítá teď zhruba s {km} km týdně.',
        planRebaseReverted: 'Běh, podle kterého se plán navýšil, se změnil nebo zmizel: plán je zpět zhruba na {km} km týdně.',
        testScheduled: 'Test je v plánu {date}.',
        proposalDeclined: 'Tempa zůstávají beze změny.',
        planDeclined: 'Plán zůstává beze změny.',
        overrideSaved: 'Změna tréninku uložena.',
        overrideRemoved: 'Trénink je zase podle plánu.',
        intakeSaved: 'Údaje o běhání uloženy.',
        screeningSaved: 'Odpovědi uloženy.',
        undo: 'Vrátit'
      }
    },
    en: {
      error: {
        'input-invalid': 'The entry is not valid.',
        'today-invalid': "Today's date is missing for the check.",
        'date-required': 'Enter the date.',
        'date-invalid': 'The date is not valid.',
        'date-future': 'The date cannot be in the future.',
        'start-time-invalid': 'Enter the start time as HH:MM, e.g. 07:30.',
        'type-invalid': 'Choose a run type.',
        'distance-required': 'Enter the distance.',
        'distance-invalid': 'Enter the distance as a number, e.g. 5.2.',
        'distance-range': 'Distance must be more than 0 and at most 300 km.',
        'duration-required': 'Enter the run time.',
        'duration-invalid': 'Enter the time as mm:ss or h:mm:ss.',
        'duration-range': 'Time must be more than 0 and at most 48 hours.',
        'effort-invalid': 'Pick an effort from 1 to 10.',
        'note-invalid': 'The note must be text.',
        'note-too-long': 'The note can be at most 1,000 characters.',
        'run-name-invalid': 'The run name must be text.',
        'run-name-too-long': 'The run name can be at most 200 characters.',
        'run-not-found': 'The run could not be found.',
        'name-invalid': 'The name must be text.',
        'name-too-long': 'The name can be at most 40 characters.',
        'goal-distance-invalid': 'Goal distance must be 1–100 km.',
        'target-invalid': 'Target time must be between 1:00 and 48:00:00.',
        'days-invalid': 'Choose 1 to 7 running days.',
        'onboarded-invalid': 'The setup status is not valid.',
        'sleep-invalid': 'Enter sleep between 0 and 24 hours.',
        'fatigue-invalid': 'Pick fatigue from 1 to 10.',
        'soreness-invalid': 'Pick muscle soreness from 0 to 10.',
        'recovery-empty': 'Fill in at least one value.',
        'recovery-not-found': 'The recovery entry could not be found.',
        'undo-invalid': 'This action can no longer be undone.',
        'date-past': 'The date cannot be in the past.',
        'template-invalid': 'Choose a workout from the library.',
        'planned-not-found': 'The planned workout could not be found.',
        'export-invalid': 'The export record is not valid.',
        'state-invalid': 'The data is not valid.',
        'serialize-failed': 'The data could not be prepared for saving.',
        'storage-full': 'Storage is full, so the changes were not saved.',
        'storage-write-failed': 'The changes could not be saved.',
        'backup-invalid': 'The backup is not valid.',
        'not-text': 'The file could not be read as text.',
        empty: 'The file is empty.',
        'too-large': 'The file is too large.',
        'json-invalid': 'The file is damaged and is not a valid VEYVO backup.',
        'not-backup': 'This file is not a VEYVO backup.',
        'wrong-app': 'This file is not a VEYVO backup.',
        'wrong-kind': 'This file is not a VEYVO backup.',
        'schema-invalid': 'The backup version is not valid.',
        'schema-newer': 'This backup comes from a newer VEYVO. Update the app first.',
        'goal-type-invalid': 'Choose a goal: a race or getting fitter.',
        'race-date-invalid': 'The race date is not valid.',
        'race-date-past': 'The race date cannot be in the past.',
        'birth-year-invalid': 'Enter the birth year as four digits, e.g. 1990.',
        'intake-invalid': 'The running details are not valid.',
        'screening-invalid': 'Answer all 7 health questions.',
        'plan-invalid': 'The plan could not be saved because it is not valid.',
        'plan-not-found': 'There is no active plan.',
        'planner-missing': 'The plan cannot be created right now. Restart the app and try again.',
        'planner-failed': 'The plan could not be put together.',
        'test-date-invalid': 'The test day must be one of the days on offer.',
        'test-too-short': 'The run is shorter than 5 km, so it cannot be the test.',
        'test-time-required': 'Enter the time of the 5 km alone.',
        'test-time-invalid': 'That time does not fit the whole run. Enter the time of the 5 km alone.',
        'test-date-blocked': 'The test cannot be within 2 days of a hard workout. Choose another day.',
        'fitness-invalid': 'The fitness score is not valid.',
        'proposal-invalid': 'The suggestion could not be found.',
        'override-invalid': 'The workout change could not be saved.',
        'override-not-found': 'The workout change could not be found.',
        'prediction-invalid': 'The time prediction is not valid.',
        'feel-invalid': 'Choose how the workout went.',
        'completion-invalid': 'Choose whether you ran the whole workout.',
        'pain-invalid': 'Choose the pain area and level from the list.',
        'course-invalid': 'Choose how hard the course was.',
        'all-out-invalid': 'Choose whether it was an all-out run.',
        'plan-session-invalid': 'The plan workout could not be found.',
        'hr-invalid': 'Enter heart rate between 1 and 300; the average cannot be above the maximum.',
        'readiness-invalid': 'Answer Yes or No and pick recovery from 1 to 5.',
        'resting-hr-invalid': 'Enter the morning heart rate between 30 and 120.'
      },
      notice: {
        painCleared: 'Noted: the pain is gone. The plan starts gently.', doctorConfirmed: 'Noted: a doctor cleared you to train.',
        testConfirmed: 'The run is logged as the test.', testRejected: 'All right, it was not the test.', testMissed: 'All right, there was no test that day. The plan finds a new day.',
        runsDropped: { one: '{n} run could not be loaded.', other: '{n} runs could not be loaded.' },
        runsAdded: { one: '{n} run added.', other: '{n} runs added.' },
        runsUpdated: { one: '{n} run updated.', other: '{n} runs updated.' },
        runsUnchanged: { one: '{n} run was already saved.', other: '{n} runs were already saved.' },
        runsMerged: { one: '{n} Strava run was merged with its manual entry.', other: '{n} Strava runs were merged with their manual entries.' },
        corrupt: 'Saved data was damaged. A copy was kept and VEYVO is starting fresh.',
        corruptCopyFailed: 'Saved data was damaged and a copy could not be kept.',
        storageReadFailed: 'Saved data cannot be read. Changes may not be saved.',
        trainingRestored: 'Your plan and training data are back from before the data was opened in an older VEYVO.',
        migrationBackupFailed: 'A copy of the data from the previous version could not be kept. Save a backup in Settings.',
        copiesDropped: 'Storage is full, so VEYVO deleted its copy of the data from the previous version. Save a backup in Settings.',
        migrated: 'Data from the previous VEYVO version was converted.',
        legacyKept: 'Older AI coach data (chat, weekly plans) is no longer shown but stays in your backups.',
        schemaNewer: 'This data comes from a newer VEYVO. Some details may not show.',
        duplicateSuspected: 'A similar run on the same day is already logged.',
        paceImplausible: 'The pace works out faster than 2:00/km. Check the time.',
        runSaved: 'Run saved.',
        runUpdated: 'Run updated.',
        runDeleted: 'Run deleted.',
        runDeletedStrava: 'Run deleted. Strava will not import it again.',
        stravaRestored: { one: '{n} deleted Strava run can be imported again.', other: '{n} deleted Strava runs can be imported again.' },
        runDeletedHealth: 'Run deleted. Apple Health will not import it again.',
        healthRestored: { one: '{n} deleted Apple Health run can be imported again.', other: '{n} deleted Apple Health runs can be imported again.' },
        plannedSaved: 'Workout scheduled.',
        plannedRemoved: 'Planned workout removed.',
        recoverySaved: 'Recovery saved.',
        profileSaved: 'Profile saved.',
        backupRestored: 'Backup restored.',
        planCreated: 'The plan is ready.',
        planArchived: 'The plan has ended.',
        pacesUpdated: 'The new paces apply.',
        pacesReverted: 'The previous paces apply again.',
        planUpdated: 'The plan is updated.',
        planRealigned: 'The plan follows what you have really run.',
        planRebased: 'Your runs lifted the plan: it now counts on about {km} km a week.',
        planRebaseReverted: 'The run that lifted the plan changed or is gone: the plan is back at about {km} km a week.',
        testScheduled: 'The test is in the plan on {date}.',
        proposalDeclined: 'The paces stay as they are.',
        planDeclined: 'The plan stays as it is.',
        overrideSaved: 'Workout change saved.',
        overrideRemoved: 'The workout follows the plan again.',
        intakeSaved: 'Running details saved.',
        screeningSaved: 'Answers saved.',
        undo: 'Undo'
      }
    }
  };

  const api = {
    SCHEMA_VERSION, STORAGE_KEY, NUTRITION_KEY, CORRUPT_KEY_PREFIX, MIGRATION_BACKUP_PREFIX,
    RUN_TYPES, LIMITS, DUPLICATE, HEALTH, MESSAGES, EXPORT_LOG_MAX,
    DEFAULT_STATE,
    migrate, migrateWithReport, normalizeRun, typeCode, parseClockDuration, isDateKey,
    load, save, restoreTraining, settleRestore, takeRawCopies, putRawCopies,
    LEGACY_BACKUP_KEY: MIGRATION_BACKUP_PREFIX + '1',
    exportBackup, parseBackup, applyBackup, mergeDigest, isMergeDigest, deletedPain, mergeThreeWay, MERGE_NORM, parseNutrition: nutritionValue, backupFileName, legacyExtras,
    mergeRuns, remapTraining, importStravaRuns, isDuplicateRun, stravaActivityIds, sortRuns,
    importHealthRuns, healthRunFrom, healthImportSince, restoreIgnoredHealth,
    validateRun, addRun, updateRun, deleteRun, restoreIgnoredStrava,
    upsertRecovery, deleteRecovery, setProfile, applyUndo,
    schedulePlanned, unschedulePlanned, logExport,
    // v3 plan engine
    DEFAULT_TRAINING, TRAINING_LIMITS, SCREENING, FEEDBACK_KEYS, PAIN_AREAS,
    normalizeTraining, normalizePlan: plan => normalizePlanRecord(plan).plan,
    INTAKE_FRESH_DAYS, intakeDate, freshIntake, setIntake, recordScreening, recordFirstMarathonAdvice, confirmSafety, startPlan, updatePlan, archivePlan, acceptFitness,
    declineProposal, addOverride, removeOverride, freezePrediction, attachPredictionResult
  };

  if (root.VeyvoI18n && typeof root.VeyvoI18n.register === 'function') {
    try { root.VeyvoI18n.register('store', MESSAGES); } catch (error) { /* texts stay available via MESSAGES */ }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.VeyvoStore = api;
})(globalThis);
