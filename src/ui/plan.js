/*
 * ui/plan.js - "Můj plán" / "My plan" page: week grid (±52 weeks), the next workout as a structured
 * step list, the session library with scheduling, and the running-days shortcut.
 * Contract: docs/ui-architecture.md (page 'plan', i18n namespace 'plan', CSS prefix 'plan-').
 *
 * The file has two halves:
 *   1. `model` - pure helpers (no DOM, no clock): week building, schedule candidates, workout stats,
 *      intensity profile, pace-basis hints, run-dialog prefill. Exported as VeyvoUI.planModel and,
 *      under Node, as module.exports, so tests/plan-model.test.js can check them.
 *   2. the page - registered with VeyvoUI.app when the runtime is present.
 *
 * Every number shown comes from the runner's data or a documented formula: run history, the
 * VeyvoTraining next-run engine, VeyvoWorkouts.derivePaces/library/estimate. Nothing is invented.
 */
(function (root) {
  'use strict';

  const Runs = root.VeyvoRuns;
  const Workouts = root.VeyvoWorkouts;
  const I18n = root.VeyvoI18n;

  // ================================================================ 1. pure model

  const WEEK_LIMIT = 52;
  const SCHEDULE_DAYS = 14;
  const TEMPLATE_RUN_TYPE = Object.freeze({
    easy: 'easy', intervals400: 'intervals', intervals1k: 'intervals', threshold: 'tempo', long: 'long', test5k: 'test5k'
  });
  // Only used to give unpaced blocks a width in the intensity drawing; never displayed.
  const DRAW_PACE = 330;
  const DRAW_OPEN_SECONDS = 120;

  function isKey(value) { return Runs.isDateKey(value); }

  /** profile.days -> sorted unique 0..6 (0 = Monday); empty means "every day" (VeyvoRuns rule). */
  function runDays(profile) {
    if (!profile || !Array.isArray(profile.days)) return [];
    return Array.from(new Set(profile.days.map(Number))).filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
  }

  /** Whole weeks between today's Monday and dateKey's Monday (negative = past). */
  function weekOffsetOf(dateKey, todayKey) {
    if (!isKey(dateKey) || !isKey(todayKey)) return 0;
    return Math.round(Runs.daysBetween(Runs.weekStartOf(todayKey), Runs.weekStartOf(dateKey)) / 7);
  }

  function clampOffset(value) {
    const n = Math.trunc(Number(value)) || 0;
    return Math.max(-WEEK_LIMIT, Math.min(WEEK_LIMIT, n));
  }

  function sessionMap(planned) {
    const map = new Map();
    (Array.isArray(planned) ? planned : []).forEach(p => { if (p && isKey(p.date)) map.set(p.date, p); });
    return map;
  }

  /**
   * buildWeek(runs, { todayKey, profile, nextRun, planned, offset }) -> { offset, monday, sunday, days, summary }
   * Day status (availability is checked BEFORE past-ness, so a past rest day reads "Volno", never
   * "Bez záznamu" - the 0.3 calendar bug):
   *   done     the day has at least one run
   *   session  a library session is scheduled (it overrides the engine's easy run on that day)
   *   missed   a scheduled session in the past without a run
   *   planned  the next-run engine's suggestion
   *   rest     not a running day
   *   today    running day, today, nothing logged yet
   *   unlogged running day in the past without a run (only from options.since on: the first logged run or the
   *            plan's creation, whichever is earlier; before that the app knew nothing, so the day stays 'open')
   *   open     running day in the future, nothing planned (or a past one before options.since)
   * canLog: past/today running day (or session day) without a run -> the "+" button.
   * canAddAnother: past/today day that already has a run -> "Přidat další běh" in the day menu.
   */
  function buildWeek(runs, options) {
    const o = options || {};
    const todayKey = o.todayKey;
    const offset = clampOffset(o.offset);
    const nextRun = o.nextRun && typeof o.nextRun === 'object' && o.nextRun.kind !== 'rest' && isKey(o.nextRun.date) ? o.nextRun : null;
    const sessions = sessionMap(o.planned);
    const strip = Runs.weekStrip(Array.isArray(runs) ? runs : [], { todayKey, profile: o.profile, nextRun, offset });
    const days = strip.map(s => {
      const session = sessions.get(s.date) || null;
      const engine = !session && s.planned ? s.planned : null;
      const isFuture = s.date > todayKey;
      const hasRuns = s.runs.length > 0;
      let status;
      if (hasRuns) status = 'done';
      else if (session) status = s.isPast ? 'missed' : 'session';
      else if (engine) status = 'planned';
      else if (!s.isRunDay) status = 'rest';
      else if (s.isToday) status = 'today';
      else if (s.isPast && (!isKey(o.since) || s.date >= o.since)) status = 'unlogged';
      else status = 'open';
      return {
        date: s.date, weekday: s.weekday, isToday: s.isToday, isPast: s.isPast, isFuture, isRunDay: s.isRunDay,
        runs: s.runs.slice(), status, session, engine,
        canLog: !isFuture && !hasRuns && (s.isRunDay || !!session),
        canAddAnother: !isFuture && hasRuns
      };
    });
    const weekRuns = [];
    days.forEach(d => d.runs.forEach(r => weekRuns.push(r)));
    const totals = Runs.totals(weekRuns);
    const plannedCount = days.filter(d => !d.runs.length && !d.isPast && (d.session || d.engine)).length;
    return {
      offset, monday: days[0].date, sunday: days[6].date, days,
      summary: { count: totals.count, distanceKm: totals.distanceKm, movingSeconds: totals.movingSeconds, plannedCount }
    };
  }

  /**
   * scheduleCandidates(todayKey, { profile, planned, nextRun, runs, count = 14 }) -> { days, preferred }
   * The next `count` days starting today. preferred: the first running day without a session and
   * without a run, else the first running day, else today.
   */
  function scheduleCandidates(todayKey, options) {
    const o = options || {};
    const count = Number.isInteger(o.count) && o.count > 0 ? o.count : SCHEDULE_DAYS;
    const daysOn = runDays(o.profile);
    const sessions = sessionMap(o.planned);
    const ranOn = new Set((Array.isArray(o.runs) ? o.runs : []).map(r => r && String(r.date || '').slice(0, 10)));
    const engineDate = o.nextRun && o.nextRun.kind !== 'rest' && isKey(o.nextRun.date) ? o.nextRun.date : null;
    const days = [];
    for (let i = 0; i < count; i++) {
      const date = Runs.addDays(todayKey, i);
      const weekday = Runs.weekdayIndex(date);
      days.push({
        date, weekday, isToday: i === 0,
        isRunDay: daysOn.length === 0 || daysOn.indexOf(weekday) >= 0,
        session: sessions.get(date) || null,
        isEngine: date === engineDate,
        hasRun: ranOn.has(date)
      });
    }
    let preferred = days.findIndex(d => d.isRunDay && !d.session && !d.hasRun);
    if (preferred < 0) preferred = days.findIndex(d => d.isRunDay);
    if (preferred < 0) preferred = 0;
    return { days, preferred };
  }

  /** Calls cb(step, inRepeat, round) for every step as it will be run (repeats expanded). */
  function eachStep(workout, cb) {
    (workout && Array.isArray(workout.steps) ? workout.steps : []).forEach(item => {
      if (item && item.kind === 'repeat') {
        for (let i = 0; i < item.count; i++) item.steps.forEach(s => cb(s, true, i));
      } else if (item) cb(item, false, 0);
    });
  }
  function midPace(target) {
    return target && target.type === 'pace' ? (target.fastSecPerKm + target.slowSecPerKm) / 2 : null;
  }
  /** Middle of the easy range from derivePaces (the estimate's pace for unpaced steps), or null. */
  function easyMid(paces) {
    return paces && paces.easy ? (paces.easy.fastSecPerKm + paces.easy.slowSecPerKm) / 2 : null;
  }

  /**
   * workoutStats(workout, paces) -> { distance: { meters, approx } | null, time: { seconds, approx } | null,
   *                                   target: { fast, slow } | { label } | null, estimate } | null
   * Exact sums when every step has that kind of duration; otherwise VeyvoWorkouts.estimate (pace
   * steps at the middle of their range, others at the middle of the easy range) marked approx.
   * Library and engine workouts only: a plan session's numbers are the planner's (sessionStats).
   */
  function workoutStats(workout, paces) {
    if (!workout || !Workouts.validate(workout).ok) return null;
    const easy = easyMid(paces);
    const estimate = Workouts.estimate(workout, { easyPaceSecPerKm: easy });
    // VeyvoWorkouts.estimate runs open-target steps at easy pace. The all-out step of the library's 5 km test
    // is timed at the runner's current 5 km pace instead (derivePaces: best / 5,
    // or goal + 15 s without a best), so the test isn't estimated as a jog.
    const allOut = paces && paces.basis && paces.basis.best5kSeconds ? paces.basis.best5kSeconds / 5 : (paces ? paces.currentSecPerKm : null);
    let allDistance = true, allTime = true, meters = 0, seconds = 0;
    eachStep(workout, s => {
      if (s.duration.type === 'distance') { meters += s.duration.meters; allTime = false; }
      else if (s.duration.type === 'time') { seconds += s.duration.seconds; allDistance = false; }
      else { allDistance = false; allTime = false; }
    });
    if (estimate && estimate.complete && easy && allOut && /^lib-test5k/.test(String(workout.id))) {
      eachStep(workout, st => {
        if (st.intensity === 'active' && st.duration.type === 'distance' && st.target.type === 'open' && typeof st.label === 'string' && st.label.trim()) {
          estimate.seconds = Math.round(estimate.seconds + st.duration.meters / 1000 * (allOut - easy));
        }
      });
    }
    const full = estimate && estimate.complete;
    const distance = allDistance ? { meters, approx: false } : (full && estimate.distanceM > 0 ? { meters: estimate.distanceM, approx: true } : null);
    const time = allTime ? { seconds, approx: false } : (full && estimate.seconds > 0 ? { seconds: estimate.seconds, approx: true } : null);
    return { distance, time, target: mainTarget(workout), estimate };
  }

  /**
   * sessionStats(session) -> { distance, time, target, hr } for a plan session: the planner's plannedKm and
   * plannedMinutes are the only source of its distance and time (exact when every step has that kind of duration).
   * hr: the upper heart-rate limit of its main step, or null.
   */
  function sessionStats(session) {
    const w = session && session.workout;
    if (!w) return null;
    let allDistance = true, allTime = true, hr = null;
    eachStep(w, s => {
      if (s.duration.type !== 'distance') allDistance = false;
      if (s.duration.type !== 'time') allTime = false;
      if (hr === null && s.intensity === 'active' && s.target && s.target.type === 'hr') hr = Math.round(s.target.highBpm);
    });
    const target = mainTarget(w);
    return {
      distance: session.race && session.race.meters > 0 ? { meters: session.race.meters, approx: false } : session.plannedKm > 0 ? { meters: Math.round(session.plannedKm * 1000), approx: !allDistance } : null,
      time: session.plannedMinutes > 0 ? { seconds: Math.round(session.plannedMinutes * 60), approx: !allTime } : null,
      target: target && target.fast ? target : null, hr
    };
  }

  /**
   * libraryFor(library, { advice, safety }) -> the library sessions that fit this runner: a beginner, and a "yes" that
   * leaves easy running only, see the easy ones; any other "yes" drops the intervals and the 5 km test. Otherwise the
   * test stays in the list; lockOf says why it cannot be run now.
   */
  function libraryFor(list, options) {
    const o = options || {};
    const reasons = (o.advice && o.advice.reasons) || [];
    const safety = o.safety || {};
    const beginner = reasons.indexOf('beginner') >= 0;
    return (list || []).filter(tpl => {
      const id = tpl.id;
      if (id === 'easy' || id === 'long') return true;
      if (beginner || (safety.doctor && safety.intensity === 'easy')) return false;
      return !(safety.doctor && (id === 'test5k' || id === 'intervals400' || id === 'intervals1k'));
    });
  }

  const LOCKS = ['screening', 'planTest', 'break', 'pain', 'readiness', 'race', 'volume', 'recentHard'];
  /** Why the 5 km test cannot be run now: the first reason of VeyvoPlanner.testAdvice to show, or null when it can. */
  function lockOf(templateId, advice) {
    if (templateId !== 'test5k' || !advice || advice.allowed === true) return null;
    const reasons = advice.reasons || [];
    return LOCKS.find(r => reasons.indexOf(r) >= 0) || (reasons.length ? 'other' : null);
  }

  /** The first active step's pace range, else its label (e.g. 'Naplno'), else null. */
  function mainTarget(workout) {
    let found = null, label = null;
    eachStep(workout, s => {
      if (found || s.intensity !== 'active') return;
      if (s.target && s.target.type === 'pace') found = { fast: s.target.fastSecPerKm, slow: s.target.slowSecPerKm };
      else if (!label && typeof s.label === 'string' && s.label.trim()) label = s.label.trim();
    });
    return found || (label ? { label } : null);
  }

  /**
   * profileBlocks(workout, { easyPace, refPace }) -> [{ intensity, seconds, level, inRepeat, labelled }]
   * A drawing of the prescription: width ~ planned seconds, height ~ intensity (faster than the
   * reference pace = taller). Decorative only; the step list carries the real numbers.
   */
  function profileBlocks(workout, options) {
    const o = options || {};
    const easy = o.easyPace > 0 ? o.easyPace : DRAW_PACE;
    const ref = o.refPace > 0 ? o.refPace : null;
    const out = [];
    eachStep(workout, (s, inRepeat) => {
      const pace = midPace(s.target) || easy;
      let seconds;
      if (s.duration.type === 'time') seconds = s.duration.seconds;
      else if (s.duration.type === 'distance') seconds = s.duration.meters / 1000 * pace;
      else seconds = DRAW_OPEN_SECONDS;
      const labelled = typeof s.label === 'string' && !!s.label.trim();
      let level;
      if (s.intensity === 'warmup' || s.intensity === 'cooldown') level = 0.34;
      else if (s.intensity === 'recovery') level = 0.22;
      else if (s.intensity === 'rest') level = 0.14;
      else if (s.target && s.target.type === 'pace' && ref) level = Math.max(0.42, Math.min(1, Math.pow(ref / pace, 2)));
      else level = labelled ? 1 : 0.62;
      out.push({ intensity: s.intensity, seconds: Math.max(1, seconds), level: Math.round(level * 100) / 100, inRepeat, labelled });
    });
    return out;
  }

  const BASIS_RANGE = Object.freeze({ easy: 'easy', long: 'easy', intervals400: 'rep400', intervals1k: 'rep1k', threshold: 'threshold' });
  /**
   * paceBasis(templateId, paces, paced) -> where a library session's target pace comes from:
   *   { rule: 'test' | 'byFeel' }
   *   { rule: 'easy'|'rep400'|'rep1k'|'threshold', from: 'goal'|'best'|'goalPlus'|'fitness', time, pace, approx, diff }
   * time = the 5 km time it starts from; pace = the base pace per km (rounded to 5 s by
   * derivePaces for goal/current, hence approx when that rounding changed it). Paces from an accepted fitness
   * score (VeyvoFitness.legacyPaces, basis.source 'fitness') all start from that score's 5 km time.
   * diff = { lo, hi }: how far the session's own range lies from that pace, in whole s/km (negative = faster),
   * computed from the numbers shown, so the caption can never disagree with them.
   */
  function paceBasis(templateId, paces, paced) {
    const out = basisOf(templateId, paces, paced);
    const range = out.pace > 0 && paces && paces[BASIS_RANGE[templateId]];
    if (range && range.fastSecPerKm > 0 && range.slowSecPerKm > 0) out.diff = { lo: Math.round(range.fastSecPerKm - out.pace), hi: Math.round(range.slowSecPerKm - out.pace) };
    return out;
  }
  function basisOf(templateId, paces, paced) {
    if (templateId === 'test5k') return { rule: 'test' };
    if (!paces || paced === false || !paces.basis) return { rule: 'byFeel' };
    if (paces.basis.source === 'fitness' && BASIS_RANGE[templateId]) {
      const rule = templateId === 'long' ? 'easy' : templateId === 'intervals400' ? 'rep400' : templateId === 'intervals1k' ? 'rep1k' : templateId;
      const time = paces.basis.best5kSeconds;
      return { rule, from: 'fitness', time, pace: paces.currentSecPerKm, approx: Math.abs(time / 5 - paces.currentSecPerKm) >= 0.5 };
    }
    const best = paces.basis.best5kSeconds, target = paces.basis.targetSeconds;
    const near = (a, b) => Math.abs(a - b) < 0.5;
    if (templateId === 'easy' || templateId === 'long') {
      if (best != null) return { rule: 'easy', from: 'best', time: best, pace: best / 5, approx: false };
      return { rule: 'easy', from: 'goalPlus', time: target, pace: paces.currentSecPerKm, approx: !near(target / 5 + 15, paces.currentSecPerKm) };
    }
    if (templateId === 'intervals400' || templateId === 'intervals1k') {
      const fromGoal = target != null;
      const time = fromGoal ? target : best;
      return { rule: templateId === 'intervals400' ? 'rep400' : 'rep1k', from: fromGoal ? 'goal' : 'best', time, pace: paces.goalSecPerKm, approx: !near(time / 5, paces.goalSecPerKm) };
    }
    if (templateId === 'threshold') {
      if (best != null) return { rule: 'threshold', from: 'best', time: best, pace: paces.currentSecPerKm, approx: !near(best / 5, paces.currentSecPerKm) };
      return { rule: 'threshold', from: 'goalPlus', time: target, pace: paces.currentSecPerKm, approx: !near(target / 5 + 15, paces.currentSecPerKm) };
    }
    return { rule: 'byFeel' };
  }

  /**
   * paceContext(target, paces) -> { lo, hi, band: { from, to }, goal, best } | null (positions 0..1,
   * left = faster). Puts a workout's target range next to the goal pace (goal time / 5) and the best
   * 5 km pace (best / 5), all from the runner's own numbers.
   */
  function paceContext(target, paces) {
    if (!target || !(target.fast > 0) || !(target.slow > target.fast)) return null;
    const b = paces && paces.basis ? paces.basis : {};
    const goal = b.targetSeconds ? b.targetSeconds / 5 : null;
    const best = b.best5kSeconds ? b.best5kSeconds / 5 : null;
    const values = [target.fast, target.slow, goal, best].filter(v => typeof v === 'number' && v > 0);
    const lo = Math.floor((Math.min.apply(null, values) - 12) / 15) * 15;
    const hi = Math.ceil((Math.max.apply(null, values) + 12) / 15) * 15;
    const at = v => v == null ? null : Math.round((v - lo) / (hi - lo) * 1000) / 1000;
    return { lo, hi, band: { from: at(target.fast), to: at(target.slow) }, goal: at(goal), best: at(best), goalPace: goal, bestPace: best };
  }

  function runTypeOf(templateId) { return TEMPLATE_RUN_TYPE[templateId] || 'easy'; }

  /**
   * prefill({ templateId, nextRun, stats }) -> { type, distance? } for the run dialog ("Zapsat výsledek").
   * Library sessions: the session's run type and its planned distance (5 km for the test); the
   * engine's easy run: its distance (none after a long break, which is time-based).
   */
  function prefill(source) {
    const s = source || {};
    const type = s.templateId ? runTypeOf(s.templateId) : 'easy';
    let distance = null;
    if (s.templateId === 'test5k') distance = 5;
    else if (!s.templateId && s.nextRun && !s.nextRun.returnAfterBreak && s.nextRun.distanceKm > 0) distance = s.nextRun.distanceKm;
    else if (s.stats && s.stats.distance) distance = Math.round(s.stats.distance.meters / 100) / 10;
    return distance ? { type, distance } : { type };
  }

  /** A result can't be logged in the future: the planned date when it has come, else today. */
  function logDate(plannedDate, todayKey) {
    return isKey(plannedDate) && plannedDate <= todayKey ? plannedDate : todayKey;
  }

  // ---------------------------------------------------------------- 0.6 plan helpers (docs/plan-engine.md)

  const DAY_STATUS_LABEL = Object.freeze({ done: 'done', harder: 'harder', easier: 'easier', partial: 'partial', missed: 'missed', rest: 'rest', planned: 'planned', today: 'today' });
  const PACE_KEYS = Object.freeze(['easy', 'marathon', 'half', 'tenK', 'threshold', 'interval', 'rep']);

  /** The active stored plan (training.plan with status 'active') or null. */
  function activePlan(state) {
    const p = state && state.training && state.training.plan;
    return p && p.status === 'active' && Array.isArray(p.weeks) && p.weeks.length ? p : null;
  }

  /**
   * trackingSince(runs, planCreatedAt, todayKey) -> the first day the app knew about the runner's running: the
   * earlier of the first logged run and the plan's creation (today when there is neither). A past running day before
   * it is never "Bez záznamu" / "Not logged" (it can still be backfilled).
   */
  function trackingSince(runs, planCreatedAt, todayKey) {
    let first = isKey(planCreatedAt) ? planCreatedAt : null;
    (Array.isArray(runs) ? runs : []).forEach(r => {
      const key = r && typeof r.date === 'string' ? r.date.slice(0, 10) : '';
      if (isKey(key) && (!first || key < first)) first = key;
    });
    return first || (isKey(todayKey) ? todayKey : null);
  }

  /**
   * weekView(runs, { todayKey, profile, nextRun, planned, offset, plan, since }) -> buildWeek() + plan overlay.
   * plan: the Materialized plan (derived.plan). With a plan the engine's suggestion is not shown
   * (the plan's own session is), a library session still wins its day (materialize rule).
   * week.plan = { index, phase, kind, targetKm, doneKm, reasons, tuneUp } | null
   * day.plan  = { session, status, runIds } | null; day.planStatus = its status.
   */
  function weekView(runs, options) {
    const o = options || {};
    const mat = o.plan && Array.isArray(o.plan.weeks) ? o.plan : null;
    const week = buildWeek(runs, Object.assign({}, o, { nextRun: mat ? null : o.nextRun }));
    const pw = mat ? mat.weeks.find(w => w && w.start === week.monday) || null : null;
    week.plan = pw ? {
      index: pw.index, phase: pw.phase, kind: pw.kind, targetKm: pw.targetKm, doneKm: pw.doneKm,
      reasons: Array.isArray(pw.reasons) ? pw.reasons : [], tuneUp: !!pw.tuneUp
    } : null;
    // sessions outside the stored weeks (the first test may fall in the pre-week, R12)
    const loose = new Map();
    if (mat) [mat.today, mat.next].forEach(x => { if (x && x.date && !mat.weeks.some(w => (w.days || []).some(dd => dd && dd.date === x.date))) loose.set(x.date, x); });
    let plannedCount = 0;
    week.days.forEach(day => {
      let pd = pw && Array.isArray(pw.days) ? pw.days.find(x => x && x.date === day.date) || null : null;
      if (!pd && loose.has(day.date)) pd = { date: day.date, session: loose.get(day.date), runIds: [], status: day.isToday ? 'today' : 'planned' };
      day.plan = pd && (pd.session || pd.status) ? { session: pd.session || null, status: pd.status || null, runIds: pd.runIds || [] } : null;
      day.planNote = pd && pd.note && !pd.session ? pd.note : null;
      day.planStatus = day.plan ? day.plan.status : null;
      if (day.plan && day.plan.session && !day.session) {
        const doneOn = day.plan.session.doneOn;
        day.doneOn = isKey(doneOn) && doneOn !== day.date ? doneOn : null;
        if (!day.runs.length && day.doneOn) { day.status = 'doneOn'; day.canLog = !day.isFuture; } // run on another day: done, not missed
        else if (!day.runs.length) {
          day.status = day.isPast ? 'missed' : day.isToday ? 'today' : 'planned';
          day.canLog = !day.isFuture;
          if (!day.isPast) plannedCount += 1;
        }
      } else if (!day.runs.length && !day.isPast && day.session) plannedCount += 1;
    });
    week.summary.plannedCount = mat ? plannedCount : week.summary.plannedCount;
    return week;
  }

  /** zones -> [{ key, fast, slow|null }] in the order E, M, HM, 10K, T, I, R (only what exists). */
  function paceRows(zones) {
    if (!zones) return [];
    const out = [];
    PACE_KEYS.forEach(k => {
      const v = zones[k];
      if (v && typeof v === 'object' && v.fast > 0) out.push({ key: k, fast: v.fast, slow: v.slow > v.fast ? v.slow : null });
      else if (typeof v === 'number' && v > 0) out.push({ key: k, fast: v, slow: null });
    });
    return out;
  }

  /** Proposal from -> to table: E, T, I, M rows from zonesBefore / zonesAfter. */
  function proposalRows(proposal) {
    const p = proposal || {};
    const before = paceRows(p.zonesBefore), after = paceRows(p.zonesAfter);
    return ['easy', 'threshold', 'interval', 'marathon'].map(k => {
      const a = before.find(r => r.key === k) || null, b = after.find(r => r.key === k) || null;
      return a || b ? { key: k, from: a, to: b } : null;
    }).filter(Boolean);
  }

  /** The previous accepted score when the last change came from a proposal ("Vrátit předchozí tempa"). */
  function revertTarget(training) {
    const list = training && Array.isArray(training.fitness) ? training.fitness : [];
    if (list.length < 2) return null;
    const last = list[list.length - 1], prev = list[list.length - 2];
    if (!last || last.source === 'initial' || last.source === 'revert') return null;
    return { from: last.score, to: prev.score, at: last.at };
  }

  /**
   * The main set of a workout (listed first in the UI): the active step or repeat block with the most
   * running time (distance counted at ~5:00 /km), so a 5 km all-out beats the 4 strides before it.
   * null for a single-step run (it has no separate main set).
   */
  function mainSet(workout) {
    const steps = workout && Array.isArray(workout.steps) ? workout.steps : [];
    if (steps.length < 2) return null;
    const secs = st => (st.duration && st.duration.type === 'time' ? st.duration.seconds : st.duration && st.duration.type === 'distance' ? st.duration.meters * 0.3 : 60);
    let best = null, bestLen = -1;
    steps.forEach(x => {
      if (!x) return;
      let len = -1;
      if (x.kind === 'repeat') len = x.count * (x.steps || []).reduce((sum, st) => sum + secs(st), 0);
      else if (x.intensity === 'active') len = secs(x);
      if (len > bestLen) { best = x; bestLen = len; }
    });
    return best;
  }

  /**
   * planHeaderInfo(stored, materialized, todayKey) -> { type, meters, raceDate, weeksLeft, block, weekInBlock, current, total, over }
   * Race: whole weeks from today's Monday to the race week. Kondice: the rolling 4-week blocks of mat.progress, so
   * the count goes on past the stored weeks.
   */
  function planHeaderInfo(stored, mat, todayKey) {
    const goal = stored && stored.goal ? stored.goal : {};
    const weeks = (mat && mat.weeks) || [];
    const prog = (mat && mat.progress) || {};
    const current = mat && Number.isInteger(mat.currentWeek) ? mat.currentWeek : 0;
    const out = {
      type: goal.type === 'fitness' ? 'fitness' : 'race', meters: goal.meters || null, raceDate: goal.raceDate || null, current,
      total: weeks.length || (stored && stored.weeks ? stored.weeks.length : 0), over: !!(mat && mat.finish && mat.finish.over)
    };
    if (out.type === 'fitness') {
      out.block = prog.block || Math.floor(Math.max(0, current) / 4) + 1;
      out.weekInBlock = prog.blockWeek || Math.max(0, current) % 4 + 1;
    } else if (isKey(out.raceDate) && isKey(todayKey)) out.weeksLeft = Math.max(0, Math.round(Runs.daysBetween(Runs.weekStartOf(todayKey), Runs.weekStartOf(out.raceDate)) / 7));
    return out;
  }

  /** The planned-session prefill for "Zapsat výsledek" (run dialog): type, distance, planSessionId. */
  function sessionPrefill(session) {
    if (!session) return { type: 'easy' };
    const out = { type: session.runType || 'easy', planSessionId: session.id };
    if (session.type === 'timeTrial') out.distance = 5;
    else if (session.race && session.race.meters > 0) out.distance = Math.round(session.race.meters / 100) / 10; // the race, without its warm-up
    else if (session.plannedKm > 0) out.distance = Math.round(session.plannedKm * 10) / 10;
    return out;
  }

  /** Formats {code, params} parameters for display: dates -> '24. 11.', decimals -> one decimal (comma in Czech). */
  function displayParams(params, fmtDate, fmtNumber) {
    const out = {};
    Object.keys(params || {}).forEach(k => {
      const v = params[k];
      if (typeof v === 'string' && isKey(v)) out[k] = fmtDate ? fmtDate(v) : v;
      else if (typeof v === 'number' && Number.isFinite(v) && !Number.isInteger(v)) out[k] = fmtNumber ? fmtNumber(v) : String(Math.round(v * 10) / 10);
      else out[k] = v;
    });
    return out;
  }

  const model = Object.freeze({
    WEEK_LIMIT, SCHEDULE_DAYS, TEMPLATE_RUN_TYPE, DAY_STATUS_LABEL, PACE_KEYS,
    runDays, weekOffsetOf, clampOffset, buildWeek, trackingSince, scheduleCandidates,
    workoutStats, sessionStats, libraryFor, lockOf, mainTarget, profileBlocks, paceBasis, paceContext, runTypeOf, prefill, logDate, easyMid,
    activePlan, weekView, paceRows, proposalRows, revertTarget, mainSet, planHeaderInfo, sessionPrefill, displayParams
  });

  // ================================================================ texts (namespace 'plan')

  const MESSAGES = {
    cs: {
      week: {
        current: 'Tento týden', previous: 'Minulý týden', next: 'Příští týden',
        ago: { one: 'Před {n} týdnem', few: 'Před {n} týdny', many: 'Před {n} týdne', other: 'Před {n} týdny' },
        ahead: { one: 'Za {n} týden', few: 'Za {n} týdny', many: 'Za {n} týdne', other: 'Za {n} týdnů' },
        nav: 'Procházení týdnů', prev: 'Předchozí týden', following: 'Následující týden',
        thisWeek: 'Tento týden', latest: 'Poslední trénink',
        none: 'Zatím bez běhu', nonePast: 'Bez běhu', planned: 'v plánu {what}',
        days: 'Dny týdne {range}'
      },
      day: {
 doneOn: 'Zaběhnuto {date}',
        rest: 'Volno', unlogged: 'Bez záznamu', runDay: 'Běžecký den', today: 'Dnes', plan: 'Plán', done: 'Splněno',
        log: 'Zapsat běh: {date}', menu: 'Možnosti dne: {date}', addAnother: 'Přidat další běh',
        editRun: 'Upravit běh {what}', openRun: 'Upravit běh: {what}', openPlan: 'Otevřít trénink: {name}',
        remove: 'Odebrat z plánu: {name}', suggested: 'Navržený běh', missed: 'Neodběhnuto', planNote: 'Plán: {name}'
      },
      next: {
        eyebrow: 'Další trénink', today: 'Dnes', fromLibrary: 'Z knihovny',
        distance: 'Vzdálenost', duration: 'Doba', target: 'Cílové tempo', hrCap: 'Tep', hrCapValue: 'do {n} tep/min', raceTime: 'Doporučený čas', racePace: 'Tempo', byFeel: 'Podle pocitu', allOut: 'Naplno',
        toWatch: 'Do hodinek', logResult: 'Zapsat výsledek',
        basisRun: 'Navrženo po běhu {date}, {distance}', basisEffort: 'Navrženo po běhu {date}, {distance}, úsilí {effort}/10',
        basisLibrary: 'Trénink z knihovny má v tento den přednost před navrženým lehkým během.',
        steps: 'Průběh tréninku',
        restTitle: 'Odpočinek',
        restText: 'Poslední běh {date} měl úsilí {effort}/10. Odpočívej, dokud se necítíš svěží. Další trénink se navrhne po tvém dalším běhu.',
        emptyTitle: 'Další trénink se ukáže po prvním běhu',
        emptyText: 'Zapiš běh a VEYVO podle času a úsilí navrhne lehký běh na nejbližší běžecký den. Mezitím si můžeš naplánovat trénink z knihovny.',
        emptyAction: 'Zapsat první běh',
        adviceTitle: 'Dnes raději odpočívej.',
        adviceToday: 'Dnešní regenerace: únava {fatigue}/10, bolest svalů {soreness}/10. Dnešní trénink odlož nebo zkrať.',
        adviceLater: 'Dnešní regenerace: únava {fatigue}/10, bolest svalů {soreness}/10. Pokud se do {date} necítíš lépe, trénink odlož nebo zkrať.'
      },
      step: { byFeel: 'podle pocitu', untilLap: 'do stisku Lap', repeat: 'Opakuj {n}×', hr: '{range} tep/min', last: '{name} (poslední)' },
      ctx: {
        title: 'Tempo v kontextu', faster: 'rychleji', slower: 'pomaleji',
        workout: 'Tento trénink', goal: 'Cílové tempo', best: 'Nejlepší 5 km'
      },
      library: {
        title: 'Knihovna tréninků',
        sub: 'Tempa z tvého cíle a nejlepšího výsledku na 5 km',
        subByFeel: 'Dokud nepotvrdíš svou výkonnost, běží se podle pocitu',
        subGoal: 'Tempa z tvého cíle na 5 km', subBest: 'Tempa z tvého nejlepšího výsledku na 5 km', subFitness: 'Tempa z tvé aktuální kondice', subPlan: 'Bez potvrzených temp se běží podle pocitu',
        limitedBeginner: 'Ukazujeme jen klidné běhy. Rychlejší tréninky přibudou, až zvládneš 30 minut běhu v kuse.',
        limitedDoctor: 'Kvůli odpovědím na zdravotní otázky ukazujeme jen tréninky bez výkonu naplno.',
        locked: {
          screening: 'Test běžíš naplno, proto je zamčený, dokud neodpovíš na 7 otázek o zdraví. Když je vše v pořádku, hned se odemkne.',
          planTest: 'Test už máš v plánu. Druhý test naplno k němu nepřidáváme.',
          break: 'Po pauze v běhání test naplno ještě nenabízíme. Odemkne se po pár týdnech pravidelného běhání.',
          pain: 'Kvůli bolesti, kterou máš zapsanou, test naplno teď nenabízíme.',
          readiness: 'Dnešní zapsaný stav na test naplno není. Vrať se k němu, až ti bude dobře.',
          race: 'Závod je moc blízko. Místo testu se počítá jeho výsledek.',
          volume: 'Na 5 km naplno je toho zatím naběháno málo. Odemkne se, až bude tvůj nejdelší běh a týden delší.',
          recentHard: 'Po nedávném závodě, testu nebo těžkém běhu test počká. Mezi výkony naplno je aspoň 14 dní.',
          other: 'Test naplno teď nenabízíme.'
        },
        testQuestions: 'Projít zdravotní otázky',
        purpose: {
          easy: 'Základ týdne. Buduje vytrvalost a pomáhá regeneraci mezi rychlými tréninky.',
          intervals400: 'Krátké rychlé úseky pro rychlost a lehký, svižný krok.',
          intervals1k: 'Delší úseky v intervalovém tempu (VO2max). Zvedají strop tvé vytrvalosti.',
          threshold: 'Úseky „příjemně ztěžka“ posouvají tempo, které vydržíš dlouho.',
          long: 'Nejdelší běh týdne v klidném tempu pro aerobní základ.',
          test5k: 'Kontrola formy. Výsledek se stane novým základem všech temp.'
        },
        toWatch: 'Do hodinek', schedule: 'Naplánovat…', scheduledOn: 'V plánu {date}',
        toWatchLabel: 'Do hodinek: {name}', scheduleLabel: 'Naplánovat: {name}', steps: 'Kroky tréninku {name}'
      },
      basis: {
        fromGoal: 'z cíle {time}', fromBest: 'z 5 km za {time}', fromGoalPlus: 'z cíle {time} + 15 s/km', fromFitness: 'z tvé formy (5 km za {time})',
        pace: '{pace} /km', paceApprox: '≈ {pace} /km', gives: 'dává',
        diff: {
          faster: 'o {a}–{b} s/km rychleji', fasterOne: 'o {a} s/km rychleji', slower: 'o {a}–{b} s/km pomaleji', slowerOne: 'o {a} s/km pomaleji',
          fasterUpTo: 'nejvýš o {b} s/km rychleji', slowerUpTo: 'nejvýš o {b} s/km pomaleji', around: 'od {a} s/km rychleji po {b} s/km pomaleji', same: 'stejné tempo'
        },
        test: 'Bez cílového tempa, naplno. Výsledek přepočítá tempa ostatních tréninků.',
        byFeel: 'Podle pocitu. Tempa se ukážou, až v plánu potvrdíš výsledek testu nebo závodu.',
        byFeelPlan: 'Podle pocitu. Tempa se ukážou, až potvrdíš výsledek testu nebo závodu.'
      },
      upcoming: {
        title: 'Naplánované tréninky',
        empty: 'Zatím nic. Trénink z knihovny přidáš tlačítkem Naplánovat.'
      },
      availability: {
        title: 'Běžecké dny', line: 'Běžecké dny: {days}', edit: 'Upravit', editLabel: 'Upravit běžecké dny',
        explain: 'Po každém zapsaném běhu VEYVO naplánuje lehký běh na nejbližší vhodný běžecký den. Trénink z knihovny má v daný den přednost.',
        on: '{day}: běžecký den', off: '{day}: volno'
      },
      schedule: {
        title: 'Naplánovat trénink',
        hint: 'Vyber den v příštích 14 dnech. Tvé běžecké dny jsou zvýrazněné.',
        grid: 'Den tréninku', confirm: 'Naplánovat',
        runDay: 'běžecký den', restDay: 'volno', hasSession: 'naplánováno: {name}', suggested: 'navržený lehký běh', hasRun: 'už máš zaběhnuto',
        replaces: 'Nahradí naplánovaný trénink {name}.', overrides: 'Má přednost před navrženým lehkým během.',
        onRest: 'Tento den nepatří mezi tvé běžecké dny.', ranAlready: 'V tento den už máš zapsaný běh.',
        already: 'Už v plánu', remove: 'Odebrat', removeLabel: 'Odebrat z plánu: {date}',
        legend: { run: 'běžecký den', session: 'trénink z knihovny', engine: 'navržený lehký běh', today: 'dnes' }
      },
      toast: { scheduled: 'Naplánováno na {date}: {name}.', removed: 'Odebráno z plánu: {name}.', moved: 'Přesunuto na {date}: {name}.', movedEasy: 'Na {date} je místo tréninku {name} lehký běh: mezi náročnými tréninky je potřeba aspoň 48 hodin.', moveRefused: 'Na {date} trénink {name} přesunout nejde, zůstává, kde byl.', skipped: 'Vynecháno: {name}.', easier: 'Lehčí verze: {name}.', targetSaved: 'Cílový čas je teď {time}.' },
      cta: {
        title: 'Tréninkový plán podle tvé výkonnosti',
        text: 'VEYVO rozvrhne přípravu po týdnech až k cíli. Tempa vycházejí z tvého aktuálního výkonu a objem z toho, co opravdu naběháš.',
        action: 'Vytvořit plán',
        error: 'Plán se teď nepodařilo sestavit. Tvoje data jsou v pořádku; zkus plán vytvořit znovu.',
        errorAction: 'Vytvořit nový plán'
      },
      goalName: { '5k': 'Závod na 5 km', '10k': 'Závod na 10 km', half: 'Půlmaraton', marathon: 'Maraton' },
      header: {
        eyebrow: 'Tréninkový plán',
        weeksLeft: { one: 'za {n} týden', few: 'za {n} týdny', many: 'za {n} týdne', other: 'za {n} týdnů' },
        raceWeek: 'závod tento týden',
        fitness: 'Kondice · blok {block}',
        week: 'Týden {n} z {total}',
        lane: 'Fáze plánu, teď týden {n}: {phase}',
        previousGoal: 'Plán je pro předchozí cíl. Nový plán vytvoříš tlačítkem „Nový plán“.',
        over: 'závod je za tebou',
        rolling: 'Týden {n} · {phase}',
        newPlan: 'Nový plán', newPlanLabel: 'Vytvořit nový plán'
      },
      health: {
        stopTitle: 'Teď bez běhu', illTitle: 'Dnes odpočinek', painTitle: 'Dnes volno kvůli bolesti', nextOn: 'Další trénink: {name}, {date}.'
      },
      note: {
        illRest: 'Nemoc potřebuje klid. Trénink se neztratí, plán ho upraví.', painStop: 'Dokud bolest trvá, trénink není v plánu.', painRest: 'Po silné bolesti tři dny bez běhu.', testMissed: 'Test byl v plánu, běh z toho dne tu zatím není.',
        weekDone: 'Týden už máš splněný, další běh dnes nepotřebuješ.', afterRaceRest: 'Po závodě volno, ať se tělo zotaví.'
      },
      prediction: {
        today: 'Dnes', likely: 'pravděpodobně', possible: 'možné rozpětí',
        projection: 'Pokud splníš plán', projectionNote: 'projekce, neověřeno',
        source: 'Odhad z: {anchor}, {km} km týdně. Rozpětí sahá dál k pomalejšímu času, protože tak to u běžců s podobnými daty obvykle dopadá.',
        none: 'Odhad času ukážeme po prvním testu naplno.',
        confirm: 'Odhad času ukážeme, až potvrdíš výsledek testu.',
        beginner: 'Plán jede podle pocitu, odhad času zatím neukazujeme.',
        stop: 'Dokud tě trápí bolest, odhad času neukazujeme.',
        doctor: 'Odhad času po odpovědi „ano“ v otázkách o zdraví neukazujeme. Nejdřív se poraď s lékařem.',
        fitness: 'Odhad na 5 a 10 km',
        goalTick: 'cíl {time}',
        lowConfidence: 'Odhad je méně jistý: {flags}.'
      },
      realism: {
        realistic: 'realistický', ambitious: 'ambiciózní', unrealistic: 'pro tento blok nereálný',
        chip: 'Cíl {time}: {verdict}',
        suggest: 'Delší plán nebo jiný cíl:',
        point: 'Cíl {time}', edge: 'Cíl {time}', pointHint: 'podle odhadu', edgeHint: 'rychlejší okraj pravděpodobného rozpětí',
        longer: 'Delší plán'
      },
      flag: {
        lowVolume: 'pod 32 km týdně', marathonSlow: 'maraton nad 4:15 je hůř předvídatelný',
        anchorOld: 'výsledek je starší než 6 měsíců', anchorFloor: 'výsledek nebyl naplno, odhad je spíš horní hranice času',
        outOfRange: 'mimo ověřený rozsah'
      },
      finish: {
        eyebrow: 'Po závodě', ask: 'Jak dopadl závod?',
        askText: 'Zapiš výsledek závodu. VEYVO podle něj upraví tempa a ukáže, jak přesný byl odhad.',
        log: 'Zapsat výsledek závodu', done: 'Závod {distance} za {time}',
        rest: 'Do {date} jen lehké běhy, ať se tělo zotaví. Nový plán dává smysl od tohoto dne.',
        next: 'Na další cíl si vytvoř nový plán.'
      },
      proposal: {
        title: 'Nová tempa k potvrzení', titlePlan: 'Návrh úpravy plánu', titleBoth: 'Návrhy k rozhodnutí',
        day: 'Den testu', dose: 'Jak přidat', realign: 'Přerovnat plán', schedule: 'Naplánovat test', keySpacing: 'náročný trénink vedle něj bude lehký', addRunDay: 'Přidat jeden běh týdně ({day})',
        accept: 'Potvrdit nová tempa', acceptInitial: 'Potvrdit tempa a spustit plán', decline: 'Ponechat současná',
        acceptLabel: 'Potvrdit nová tempa: {what}', declineLabel: 'Ponechat současná tempa: {what}',
        later: 'Teď ne', laterLabel: 'Teď ne: {what}',
        table: 'Tempa teď a nově', now: 'Teď', next: 'Nově',
        failed: 'Návrh se nepodařilo použít. Zkus to prosím znovu.',
        revert: 'Vrátit předchozí tempa', reverted: 'Tempa jsou zpět na skóre kondice {score}.',
        fallback: {
          initial: '{what}: skóre kondice {to}. Potvrď tempa a plán se spustí.',
          anchorUp: '{what}: skóre kondice z {from} na {to}.',
          anchorDown: '{what}: skóre kondice z {from} na {to}.',
          trendUp: 'Kvalitní tréninky šly poslední týdny lehčeji než plán. Navrhujeme skóre kondice z {from} na {to}.',
          retest: 'Po delší pauze je čas na kontrolní test.',
          doseIncrease: 'Plán zvládáš pravidelně. Můžeš přidat jeden běh týdně nebo zhruba 10 % objemu.',
          realign: 'Několik tréninků po sobě vypadlo. Navrhujeme plán srovnat podle toho, kde teď jsi.'
        }
      },
      readiness: { title: 'Připravenost na trénink', softened: 'Upraveno podle dnešní připravenosti.' },
      kind: { recovery: 'Odlehčovací týden', taper: 'Ladění formy', race: 'Závodní týden', test: 'Testovací týden', tuneUp: 'Přípravný závod' },
      status: { done: 'Splněno', harder: 'Těžší', easier: 'Lehčí', partial: 'Zkráceno', missed: 'Vynecháno', rest: 'Volno', planned: 'Plán', today: 'Dnes' },
      phase: { base: 'Základní příprava', build: 'Tempová příprava', specific: 'Specifická příprava', taper: 'Ladění formy', race: 'Závodní týden', walkToRun: 'Od chůze k běhu', bridge: 'Příprava na plán', test: 'Test' },
      session: { timeTrial: 'Kontrolní test 5 km', talkTest: 'Test 20 min konverzačně' },
      target: { line: 'Cíl {target} km · hotovo {done} km', walk: 'Týden podle času, ne kilometrů', why: 'Proč tolik' },
      test: {
        eyebrow: 'První krok',
        timeTrialHow: 'Rozklus, 5 km naplno, výklus. Zapiš čas a z výsledku spočítáme tempa celého plánu.',
        talkTestHow: '20 min tak, aby šlo mluvit; chůze je v pořádku. Po zapsání se plán spustí.',
        waiting: 'Plán čeká na test. Tréninky s tempy se ukážou po potvrzení výsledku.',
        waitingTalk: 'Plán čeká na test. Spustí se, jakmile ho zapíšeš.',
        confirm: 'Test je zapsaný. Potvrď nová tempa a plán se spustí.', confirmRun: 'V den testu máš zapsaný běh. Odpověz nahoře, jestli to byl test.', confirmMissed: 'Test byl v plánu, běh z toho dne tu zatím není. Odpověz nahoře, jestli proběhl.',
        noTest: 'Test naplno poběžíš, až bude dost naběháno a zdravotní otázky budou bez „ano“. Do té doby plán jede podle pocitu.',
        postponed: 'Dnes test odkládáme podle kontroly připravenosti.',
        problem: { distance: 'Zapsaný test nejde použít: vzdálenost není 5 km. Uprav běh tak, aby v něm bylo jen testovaných 5 km.', stopped: 'Zapsaný test nejde použít, protože nebyl doběhnutý. Nový test naplno ti nabídneme nejdřív za 14 dní.', notAllOut: 'Zapsaný test nejde použít k výpočtu temp, protože nebyl naplno.', implausible: 'Zapsaný test nejde použít: čas vychází nepravděpodobně. Zkontroluj vzdálenost a čas.' },
        overdue: 'Test byl naplánovaný na {date}. Zaběhni ho, až budeš mít odpočaté nohy, a zapiš výsledek.',
        beginner: 'Doporučujeme plán podle pocitu',
        beginnerText: 'Test ukázal, že ti víc sedne plán podle úsilí, bez cílových temp. Projdi shrnutí a plán uprav.',
        open: 'Upravit plán'
      },
      plan: {
        week: 'Týden {n} · {phase}', mainSet: 'Hlavní část', all: 'Celý průběh',
        sourcePaces: 'Tempa ze skóre kondice {score} ({what})',
        sourceHr: 'strop tepu {cap} z max. tepu {max} ({source})',
        restTitle: 'Dnes volno podle plánu', restText: 'Další trénink: {name}, {date}.',
        keyDay: 'Klíčový trénink',
        finished: 'Plán je splněný.'
      },
      overview: {
        title: 'Přehled plánu', week: 'Týden {n}', current: 'tento týden',
        km: '{km} km', long: 'dlouhý běh {km} km', keys: 'Klíčové tréninky: {names}',
        raceDay: 'Závodní den',
        noDetail: 'Tréninky se rozepíšou, až se týden přiblíží.',
        toggle: 'Týden {n}, {range}'
      },
      paces: {
        title: 'Tvoje tempa',
        easy: 'Lehké', marathon: 'Maratonské', half: 'Půlmaratonské', tenK: 'Na 10 km', threshold: 'Prahové', interval: 'Intervaly', rep: 'Krátké úseky',
        why: {
          easy: 'Konverzační tempo, většina týdne.', marathon: 'Tempo celého maratonu.', half: 'Tempo celého půlmaratonu.',
          tenK: 'Tempo závodu na 10 km.', threshold: 'Příjemně ztěžka, zhruba hodinové závodní úsilí.',
          interval: 'Tvrdé úseky 3–5 minut.', rep: 'Krátké rychlé úseky pro lehký a rychlý krok.'
        },
        source: 'Ze skóre kondice {score} ({what}).',
        hrMax: 'Max. tep', lthr: 'Tep na prahu (odhad)', easyMax: 'Strop lehkého běhu', recoveryMax: 'Strop regenerace', marathonMax: 'Strop maratonského tempa',
        hrObserved: 'nejvyšší tep z: {what}', hrTanaka: 'odhad podle věku (208 − 0,7 × věk), ±{pm} tepů',
        hrNone: 'Max. tep zatím neznáme, plán proto lehké běhy řídí tempem a pocitem.',
        bpm: '{n} tep/min',
        none: 'Tempa ukážeme po testu naplno a potvrzení výsledku.', confirm: 'Tempa ukážeme, až potvrdíš výsledek testu.', byFeel: 'Plán jede podle pocitu, tempa zatím nepoužívá.'
      },
      what: { run: '{type} {distance} za {time}, {date}', test: '{type} za {time}, {date}', runPlain: '{type} {distance} za {time}', testPlain: '{type} za {time}' },
      menu: { move: 'Přesunout', skip: 'Vynechat', easier: 'Lehčí verze', toWatch: 'Do hodinek', log: 'Zapsat výsledek' },
      move: {
        title: 'Přesunout trénink', hint: 'Vyber nový den. Dny, které se nehodí, mají napsaný důvod.', none: 'Žádný den v okolí se nehodí bez kompromisu. U každého je napsané, co se stane.', nowhere: 'Tenhle trénink teď přesunout nejde. Můžeš ho vynechat nebo zkrátit.', confirm: 'Přesunout', grid: 'Nový den', best: 'nejlepší volba',
        reason: { keySpacing: 'bude z něj lehký běh: méně než 48 hodin od náročného tréninku', hasSession: 'trénink z toho dne odpadne', longSpacing: 'těsně u dlouhého běhu', otherWeek: 'přidá kilometry do dalšího týdne', afterBreak: 'krátce po pauze, bude z něj lehký běh', afterRace: 'krátce po závodě, bude z něj lehký běh', recentPain: 'kvůli nedávné bolesti bude lehký', beforeRace: 'těsně před závodem, bude z něj lehký běh' }
      }
    },
    en: {
      week: {
        current: 'This week', previous: 'Last week', next: 'Next week',
        ago: { one: '{n} week ago', other: '{n} weeks ago' },
        ahead: { one: 'In {n} week', other: 'In {n} weeks' },
        nav: 'Browse weeks', prev: 'Previous week', following: 'Following week',
        thisWeek: 'This week', latest: 'Latest run',
        none: 'No runs yet', nonePast: 'No runs', planned: '{what} planned',
        days: 'Days of the week {range}'
      },
      day: {
 doneOn: 'Done on {date}',
        rest: 'Rest day', unlogged: 'Not logged', runDay: 'Running day', today: 'Today', plan: 'Plan', done: 'Done',
        log: 'Log a run: {date}', menu: 'Day options: {date}', addAnother: 'Add another run',
        editRun: 'Edit run {what}', openRun: 'Edit run: {what}', openPlan: 'Open workout: {name}',
        remove: 'Remove from plan: {name}', suggested: 'Suggested run', missed: 'Not done', planNote: 'Plan: {name}'
      },
      next: {
        eyebrow: 'Next workout', today: 'Today', fromLibrary: 'From the library',
        distance: 'Distance', duration: 'Duration', target: 'Target pace', hrCap: 'Heart rate', hrCapValue: 'up to {n} bpm', raceTime: 'Suggested time', racePace: 'Pace', byFeel: 'By feel', allOut: 'All-out',
        toWatch: 'Send to watch', logResult: 'Log result',
        basisRun: 'Suggested after your run on {date}, {distance}', basisEffort: 'Suggested after your run on {date}, {distance}, effort {effort}/10',
        basisLibrary: 'A library session takes priority over the suggested easy run on this day.',
        steps: 'Workout steps',
        restTitle: 'Rest',
        restText: 'Your last run on {date} was effort {effort}/10. Rest until you feel fresh. The next workout is suggested after your next run.',
        emptyTitle: 'Your next workout appears after your first run',
        emptyText: 'Log a run and VEYVO suggests an easy run on your next running day, based on its time and effort. Meanwhile you can schedule a session from the library.',
        emptyAction: 'Log your first run',
        adviceTitle: 'Better rest today.',
        adviceToday: 'Today’s check-in: fatigue {fatigue}/10, muscle soreness {soreness}/10. Postpone or shorten today’s workout.',
        adviceLater: 'Today’s check-in: fatigue {fatigue}/10, muscle soreness {soreness}/10. If you don’t feel better by {date}, postpone or shorten the workout.'
      },
      step: { byFeel: 'by feel', untilLap: 'until you press Lap', repeat: 'Repeat {n}×', hr: '{range} bpm', last: '{name} (last one)' },
      ctx: {
        title: 'Pace in context', faster: 'faster', slower: 'slower',
        workout: 'This workout', goal: 'Goal pace', best: 'Best 5 km'
      },
      library: {
        title: 'Session library',
        sub: 'Paces from your goal and your best 5 km',
        subByFeel: 'Until you confirm your fitness, sessions are run by feel',
        subGoal: 'Paces from your 5 km goal', subBest: 'Paces from your best 5 km', subFitness: 'Paces from your current fitness', subPlan: 'Without confirmed paces, sessions are run by feel',
        limitedBeginner: 'Only easy runs are shown. Faster sessions appear once you can run 30 minutes in one go.',
        limitedDoctor: 'Because of your health answers only sessions without all-out efforts are shown.',
        locked: {
          screening: 'The test is all-out, so it stays locked until you answer 7 questions about your health. If all is well, it unlocks at once.',
          planTest: 'A test is already in your plan. We do not add a second all-out one.',
          break: 'We do not offer an all-out test right after a break. It unlocks after a few weeks of regular running.',
          pain: 'Because of the pain you logged we do not offer an all-out test now.',
          readiness: 'How you feel today does not suit an all-out test. Come back to it when you feel well.',
          race: 'The race is too close. Its result counts instead of a test.',
          volume: 'There is too little running yet for 5 km all-out. It unlocks once your longest run and your week are longer.',
          recentHard: 'After a recent race, test or hard run the test waits. All-out efforts are at least 14 days apart.',
          other: 'We do not offer an all-out test now.'
        },
        testQuestions: 'Answer the health questions',
        purpose: {
          easy: 'The base of the week. Builds endurance and helps you recover between faster sessions.',
          intervals400: 'Short fast reps for speed and a light, quick stride.',
          intervals1k: 'Longer reps at interval pace (VO2max). They raise your aerobic ceiling.',
          threshold: '“Comfortably hard” reps raise the pace you can hold for a long time.',
          long: 'The longest run of the week at a relaxed pace, for your aerobic base.',
          test5k: 'A fitness check. The result becomes the new basis for every pace.'
        },
        toWatch: 'Send to watch', schedule: 'Schedule…', scheduledOn: 'Planned {date}',
        toWatchLabel: 'Send to watch: {name}', scheduleLabel: 'Schedule: {name}', steps: 'Steps of {name}'
      },
      basis: {
        fromGoal: 'goal {time}', fromBest: '5 km in {time}', fromGoalPlus: 'goal {time} + 15 s/km', fromFitness: 'your current form (5 km in {time})',
        pace: '{pace} /km', paceApprox: '≈ {pace} /km', gives: 'gives',
        diff: {
          faster: '{a}–{b} s/km faster', fasterOne: '{a} s/km faster', slower: '{a}–{b} s/km slower', slowerOne: '{a} s/km slower',
          fasterUpTo: 'up to {b} s/km faster', slowerUpTo: 'up to {b} s/km slower', around: 'from {a} s/km faster to {b} s/km slower', same: 'the same pace'
        },
        test: 'No target pace, all-out. The result recalculates the paces of the other sessions.',
        byFeel: 'By feel. Paces appear once you confirm a test or race result in the plan.',
        byFeelPlan: 'By feel. Paces appear once you confirm a test or race result.'
      },
      upcoming: {
        title: 'Scheduled sessions',
        empty: 'Nothing yet. Add a library session with Schedule.'
      },
      availability: {
        title: 'Running days', line: 'Running days: {days}', edit: 'Edit', editLabel: 'Edit running days',
        explain: 'After every logged run, VEYVO plans an easy run on your next suitable running day. A library session takes priority on its day.',
        on: '{day}: running day', off: '{day}: rest day'
      },
      schedule: {
        title: 'Schedule a session',
        hint: 'Pick a day in the next 14 days. Your running days are highlighted.',
        grid: 'Workout day', confirm: 'Schedule',
        runDay: 'running day', restDay: 'rest day', hasSession: 'planned: {name}', suggested: 'suggested easy run', hasRun: 'run already logged',
        replaces: 'Replaces the planned session {name}.', overrides: 'Takes priority over the suggested easy run.',
        onRest: 'This day is not one of your running days.', ranAlready: 'You already logged a run on this day.',
        already: 'Already planned', remove: 'Remove', removeLabel: 'Remove from plan: {date}',
        legend: { run: 'running day', session: 'library session', engine: 'suggested easy run', today: 'today' }
      },
      toast: { scheduled: 'Scheduled for {date}: {name}.', removed: 'Removed from plan: {name}.', moved: 'Moved to {date}: {name}.', movedEasy: 'On {date} there is an easy run instead of {name}: hard sessions need at least 48 hours between them.', moveRefused: '{name} cannot be moved to {date}, so it stays where it was.', skipped: 'Skipped: {name}.', easier: 'Easier version: {name}.', targetSaved: 'Your target time is now {time}.' },
      cta: {
        title: 'A training plan built on your fitness',
        text: 'VEYVO lays out your training week by week up to your goal. Paces come from your current performance and volume from what you actually run.',
        action: 'Create a plan',
        error: 'The plan could not be built right now. Your data is fine; try creating the plan again.',
        errorAction: 'Create a new plan'
      },
      goalName: { '5k': '5 km race', '10k': '10 km race', half: 'Half marathon', marathon: 'Marathon' },
      header: {
        eyebrow: 'Training plan',
        weeksLeft: { one: 'in {n} week', other: 'in {n} weeks' },
        raceWeek: 'race this week',
        fitness: 'Get fitter · block {block}',
        week: 'Week {n} of {total}',
        lane: 'Plan phases, now week {n}: {phase}',
        previousGoal: 'This plan is for your previous goal. Create a new one with the “New plan” button.',
        over: 'the race is behind you',
        rolling: 'Week {n} · {phase}',
        newPlan: 'New plan', newPlanLabel: 'Create a new plan'
      },
      health: {
        stopTitle: 'No running now', illTitle: 'Rest today', painTitle: 'Rest today because of pain', nextOn: 'Next session: {name}, {date}.'
      },
      note: {
        illRest: 'Illness needs rest. Nothing is lost, the plan adapts.', painStop: 'While the pain lasts, no session is planned.', painRest: 'Three days without running after strong pain.', testMissed: 'A test was planned; there is no run from that day yet.',
        weekDone: 'This week is done, you do not need another run today.', afterRaceRest: 'A day off after the race so your body recovers.'
      },
      prediction: {
        today: 'Today', likely: 'likely', possible: 'possible range',
        projection: 'If you follow the plan', projectionNote: 'projection, not verified',
        source: 'Estimated from: {anchor}, {km} km a week. The range reaches further towards a slower time, because that is how it usually turns out for runners with similar data.',
        none: 'We show a time estimate after your first all-out test.',
        confirm: 'We show a time estimate once you confirm your test result.',
        beginner: 'The plan goes by feel, so there is no time estimate yet.',
        stop: 'While the pain lasts we show no time prediction.',
        doctor: 'After a "yes" in the health questions we show no time prediction. Talk to a doctor first.',
        fitness: 'Estimate for 5 and 10 km',
        goalTick: 'goal {time}',
        lowConfidence: 'The estimate is less certain: {flags}.'
      },
      realism: {
        realistic: 'realistic', ambitious: 'ambitious', unrealistic: 'not realistic for this block',
        chip: 'Goal {time}: {verdict}',
        suggest: 'A longer plan or a different goal:',
        point: 'Goal {time}', edge: 'Goal {time}', pointHint: 'from the estimate', edgeHint: 'faster edge of the likely range',
        longer: 'Longer plan'
      },
      flag: {
        lowVolume: 'under 32 km a week', marathonSlow: 'a marathon over 4:15 is harder to predict',
        anchorOld: 'the result is older than 6 months', anchorFloor: 'the result was not all-out, so the estimate is more of a slowest time',
        outOfRange: 'outside the verified range'
      },
      finish: {
        eyebrow: 'After the race', ask: 'How did the race go?',
        askText: 'Log your race result. VEYVO adjusts your paces from it and shows how accurate the estimate was.',
        log: 'Log the race result', done: 'Race {distance} in {time}',
        rest: 'Only easy running until {date} so your body can recover. A new plan makes sense from that day.',
        next: 'Create a new plan for your next goal.'
      },
      proposal: {
        title: 'New paces to confirm', titlePlan: 'Suggested plan change', titleBoth: 'Suggestions to decide',
        day: 'Test day', dose: 'How to add', realign: 'Rearrange the plan', schedule: 'Schedule the test', keySpacing: 'the hard session next to it becomes easy', addRunDay: 'Add one run a week ({day})',
        accept: 'Confirm new paces', acceptInitial: 'Confirm paces and start the plan', decline: 'Keep current paces',
        acceptLabel: 'Confirm new paces: {what}', declineLabel: 'Keep current paces: {what}',
        later: 'Not now', laterLabel: 'Not now: {what}',
        table: 'Paces now and new', now: 'Now', next: 'New',
        failed: 'The suggestion could not be used. Please try again.',
        revert: 'Restore previous paces', reverted: 'Paces are back at fitness score {score}.',
        fallback: {
          initial: '{what}: fitness score {to}. Confirm the paces and the plan starts.',
          anchorUp: '{what}: fitness score from {from} to {to}.',
          anchorDown: '{what}: fitness score from {from} to {to}.',
          trendUp: 'Your quality sessions have felt easier than planned in recent weeks. We suggest fitness score from {from} to {to}.',
          retest: 'After a longer break it is time for a check test.',
          doseIncrease: 'You follow the plan regularly. You can add one run a week or about 10% more volume.',
          realign: 'Several sessions in a row were missed. We suggest realigning the plan to where you are now.'
        }
      },
      readiness: { title: 'Readiness for the session', softened: 'Adjusted to today’s readiness.' },
      kind: { recovery: 'Recovery week', taper: 'Taper', race: 'Race week', test: 'Test week', tuneUp: 'Tune-up race' },
      status: { done: 'Done', harder: 'Harder', easier: 'Easier', partial: 'Shortened', missed: 'Missed', rest: 'Rest day', planned: 'Plan', today: 'Today' },
      phase: { base: 'Base phase', build: 'Build phase', specific: 'Specific phase', taper: 'Taper', race: 'Race week', walkToRun: 'Walk to run', bridge: 'Getting ready', test: 'Test' },
      session: { timeTrial: '5 km time trial', talkTest: '20 min conversation test' },
      target: { line: 'Target {target} km · done {done} km', walk: 'This week is set by time, not kilometres', why: 'Why this much' },
      test: {
        eyebrow: 'First step',
        timeTrialHow: 'Warm up, run 5 km all-out, cool down. Log your time and we work out the paces for the whole plan.',
        talkTestHow: '20 min at a pace where you can still talk; walking is fine. The plan starts once you log it.',
        waiting: 'The plan is waiting for your test. Sessions with paces appear once you confirm the result.',
        waitingTalk: 'The plan is waiting for your test. It starts as soon as you log it.',
        confirm: 'Your test is logged. Confirm the new paces and the plan starts.', confirmRun: 'There is a run on the test day. Answer above whether it was the test.', confirmMissed: 'A test was planned, but there is no run from that day yet. Answer above whether it happened.',
        noTest: 'An all-out test comes once you run enough and your health answers allow it. Until then the plan goes by feel.',
        postponed: 'After the readiness check we postpone today’s test.',
        problem: { distance: 'The logged test cannot be used: the distance is not 5 km. Edit the run so it holds only the 5 km test.', stopped: 'The logged test cannot be used because it was not finished. We offer a new all-out test in 14 days at the earliest.', notAllOut: 'The logged test cannot be used for paces because it was not all-out.', implausible: 'The logged test cannot be used: the time looks implausible. Check the distance and the time.' },
        overdue: 'The test was planned for {date}. Run it when you feel rested and log the result.',
        beginner: 'We recommend a plan by feel',
        beginnerText: 'The test showed that an effort-based plan without target paces suits you better. Review the summary and adjust the plan.',
        open: 'Adjust plan'
      },
      plan: {
        week: 'Week {n} · {phase}', mainSet: 'Main set', all: 'Full session',
        sourcePaces: 'Paces from fitness score {score} ({what})',
        sourceHr: 'heart rate cap {cap} from max heart rate {max} ({source})',
        restTitle: 'Rest day in your plan', restText: 'Next session: {name}, {date}.',
        keyDay: 'Key session',
        finished: 'The plan is complete.'
      },
      overview: {
        title: 'Plan overview', week: 'Week {n}', current: 'this week',
        km: '{km} km', long: 'long run {km} km', keys: 'Key sessions: {names}',
        raceDay: 'Race day',
        noDetail: 'Sessions are filled in as the week gets closer.',
        toggle: 'Week {n}, {range}'
      },
      paces: {
        title: 'Your paces',
        easy: 'Easy', marathon: 'Marathon', half: 'Half marathon', tenK: '10 km', threshold: 'Threshold', interval: 'Intervals', rep: 'Repetitions',
        why: {
          easy: 'Conversational pace, most of the week.', marathon: 'The pace of the whole marathon.', half: 'The pace of the whole half marathon.',
          tenK: 'Your 10 km race pace.', threshold: 'Comfortably hard, about one hour of race effort.',
          interval: 'Hard reps of 3–5 minutes.', rep: 'Short fast reps for a light, quick stride.'
        },
        source: 'From fitness score {score} ({what}).',
        hrMax: 'Max heart rate', lthr: 'Threshold heart rate (estimate)', easyMax: 'Easy run cap', recoveryMax: 'Recovery cap', marathonMax: 'Marathon pace cap',
        hrObserved: 'highest heart rate from: {what}', hrTanaka: 'age estimate (208 − 0.7 × age), ±{pm} bpm',
        hrNone: 'Your max heart rate is not known yet, so easy runs are guided by pace and feel.',
        bpm: '{n} bpm',
        none: 'Paces appear after an all-out test once you confirm its result.', confirm: 'Paces appear once you confirm your test result.', byFeel: 'The plan goes by feel and uses no paces yet.'
      },
      what: { run: '{type} {distance} in {time}, {date}', test: '{type} in {time}, {date}', runPlain: '{type} {distance} in {time}', testPlain: '{type} in {time}' },
      menu: { move: 'Move', skip: 'Skip', easier: 'Easier version', toWatch: 'Send to watch', log: 'Log result' },
      move: {
        title: 'Move session', hint: 'Choose a new day. Days that do not fit say why.', none: 'No nearby day fits without a compromise. Each one says what would happen.', nowhere: 'This session cannot be moved now. You can skip or shorten it.', confirm: 'Move', grid: 'New day', best: 'best choice',
        reason: { keySpacing: 'becomes an easy run: under 48 hours from a hard session', hasSession: 'that day’s session is dropped', longSpacing: 'right next to the long run', otherWeek: 'adds kilometres to the next week', afterBreak: 'soon after a break, becomes an easy run', afterRace: 'soon after a race, becomes an easy run', recentPain: 'easy because of recent pain', beforeRace: 'just before the race, becomes an easy run' }
      }
    }
  };
  if (I18n) I18n.register('plan', MESSAGES);

  if (typeof module !== 'undefined' && module.exports) module.exports = Object.assign({ MESSAGES }, model);
  const UI = root.VeyvoUI;
  if (UI) UI.planModel = model;
  const app = UI && UI.app;
  if (!app || !root.document) return; // Node tests: model + texts only

  // ================================================================ 2. page

  const Store = root.VeyvoStore;
  const dom = UI.dom, h = dom.h, fmt = UI.fmt, icons = UI.icons, motion = UI.motion, charts = UI.charts;
  const t = (key, params) => app.t(key, params);
  const NB = fmt.NB;

  let weekOffset = 0;          // shown week relative to today's week
  let weekSlide = 0;           // -1 / +1: animate the days in from that side on the next render
  let flashDate = null;        // day cell to highlight once after scheduling
  let pendingFocus = null;     // data-key to focus after the next render (when the old target is gone)

  // ---------------------------------------------------------------- small builders

  function paceRange(fast, slow) { return fmt.pace(fast) + '–' + fmt.pace(slow); }
  function paceRangeUnit(fast, slow) { return paceRange(fast, slow) + NB + '/km'; }
  function rangeVal(target, cls) { return dom.val(paceRange(target.fast, target.slow), '/km', { cls }); }
  function kmVal(meters, cls) { return dom.val(fmt.km(meters / 1000), 'km', { cls }); }
  function minutesOf(seconds) { return Math.max(1, Math.round(seconds / 60)); }
  /** 47 min -> [47 min]; 65 min -> [1 h] [5 min] (Barlow numbers, small units). */
  function durationVal(seconds, cls) {
    const total = minutesOf(seconds);
    const hrs = Math.floor(total / 60), mins = total % 60;
    if (!hrs) return dom.val(String(total), 'min', { cls });
    return h('span.plan-dur', { class: cls }, dom.val(String(hrs), 'h'), mins ? [NB, dom.val(String(mins), 'min')] : null);
  }
  function approx(node, isApprox) { return isApprox ? h('span.plan-approx', h('span.plan-approx-sign', { 'aria-hidden': 'true' }, '≈' + NB), node) : node; }
  function stepAmount(step, locale) {
    const d = step.duration;
    if (d.type === 'time') return fmt.typo(Workouts.format.time(d.seconds));
    if (d.type === 'distance') return fmt.typo(Workouts.format.distance(d.meters, locale));
    return t('plan.step.untilLap');
  }
  function stepTarget(step) {
    const tg = step.target;
    if (tg && tg.type === 'pace') return { text: paceRangeUnit(tg.fastSecPerKm, tg.slowSecPerKm), strong: true };
    if (tg && tg.type === 'hr') return { text: t('plan.step.hr', { range: Workouts.format.hrRange(tg, I18n.getLocale()) }), strong: true };
    if (step.intensity === 'active' && step.label) return { text: '', strong: false };
    return { text: t('plan.step.byFeel'), strong: false };
  }
  function groupOfTemplate(templateId) { return charts.groupOf(model.runTypeOf(templateId)); }
  function templateName(tpl) { return tpl ? fmt.typo(t(tpl.nameKey, tpl.params)) : ''; }
  function sessionName(entry) {
    if (!entry) return '';
    if (entry.template) return templateName(entry.template);
    return entry.workout ? fmt.typo(entry.workout.name) : String(entry.templateId || '');
  }
  function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
  function shortDate(key) { return fmt.date(key, 'short'); }
  function runWhat(run) { return fmt.kmUnit(run.distance) + ', ' + fmt.duration(run.movingSeconds); }

  function openExport(params) {
    const name = app.dialogs.has('workoutExport') ? 'workoutExport' : 'workout';
    app.dialogs.open(name, { workout: clone(params.workout), date: params.date || undefined, templateId: params.templateId || undefined });
  }
  function openLog(date, prefill) {
    app.dialogs.open('run', prefill ? { mode: 'new', date, prefill } : { mode: 'new', date });
  }
  function unschedule(entry, focusKey) {
    const name = sessionName(entry);
    pendingFocus = focusKey || null;
    app.update(s => Store.unschedulePlanned(s, entry.date), {
      reason: 'plan-unschedule', toast: t('plan.toast.removed', { name }), undo: true
    });
  }

  /** Intensity profile: one block per step as run (repeats expanded). Decorative (aria-hidden). */
  function profile(workout, d, group, opts) {
    const o = opts || {};
    const blocks = model.profileBlocks(workout, { easyPace: model.easyMid(d.paces), refPace: d.paces ? d.paces.goalSecPerKm : null });
    const total = blocks.reduce((sum, b) => sum + b.seconds, 0) || 1;
    return h('div.plan-profile', { class: [o.small && 'plan-profile-sm', 'plan-g-' + group], 'aria-hidden': 'true' },
      blocks.map((b, i) => h('i', {
        class: ['plan-blk', 'plan-blk-' + b.intensity, b.labelled && 'plan-blk-all', o.animate !== false && 'grow-y'],
        style: { flexGrow: String(Math.max(0.001, b.seconds / total * 100)), '--lv': String(b.level), '--i': String(Math.min(i, 14)) }
      })));
  }

  /** Target range vs goal pace vs best 5 km pace on one fast-to-slow track (numbers in the legend). */
  function paceContextNode(target, d, group) {
    const c = model.paceContext(target, d.paces);
    if (!c) return null;
    const pct = v => (v * 100).toFixed(1) + '%';
    const item = (cls, label, value) => h('li', h('i', { class: 'plan-ctx-key ' + cls, 'aria-hidden': 'true' }),
      h('span.plan-ctx-k', label), h('span.plan-ctx-v.num', value));
    return h('div.plan-ctx', { class: 'plan-g-' + group },
      h('div.plan-ctx-head', h('span.plan-ctx-title', t('plan.ctx.title'))),
      h('div.plan-ctx-track', { 'aria-hidden': 'true' },
        h('i.plan-ctx-rail'),
        h('i.plan-ctx-band.grow-x', { style: { left: pct(c.band.from), width: pct(Math.max(0.012, c.band.to - c.band.from)) } }),
        c.best != null ? h('i.plan-ctx-mark.plan-ctx-best.pop', { style: { left: pct(c.best), '--i': '3' } }) : null,
        c.goal != null ? h('i.plan-ctx-mark.plan-ctx-goal.pop', { style: { left: pct(c.goal), '--i': '4' } }) : null),
      h('div.plan-ctx-axis', { 'aria-hidden': 'true' },
        h('span', h('span.num', fmt.pace(c.lo)), ' ', t('plan.ctx.faster')),
        h('span', t('plan.ctx.slower'), ' ', h('span.num', fmt.pace(c.hi)))),
      h('ul.plan-ctx-legend',
        item('plan-ctx-key-band', t('plan.ctx.workout'), paceRangeUnit(target.fast, target.slow)),
        c.goalPace ? item('plan-ctx-key-goal', t('plan.ctx.goal'), fmt.paceUnit(c.goalPace)) : null,
        c.bestPace ? item('plan-ctx-key-best', t('plan.ctx.best'), fmt.paceUnit(c.bestPace)) : null));
  }

  /** The last rep of a set stands alone (no recovery after it): the same step as the one repeated before it. */
  function lastRep(before, step) {
    const same = before && before.kind === 'repeat' && before.steps.find(x => x.intensity === 'active');
    return !!same && step.intensity === 'active' && JSON.stringify(same.duration) === JSON.stringify(step.duration);
  }

  /** Structured step list: warm-up / repeat block / cool-down with paces. */
  function stepList(workout, ctx, group, label) {
    const locale = ctx.locale;
    const row = (step, inRepeat, last) => {
      const target = stepTarget(step);
      const name = Workouts.stepName(step, locale, inRepeat);
      return h('li.plan-step', { class: 'plan-step-' + step.intensity },
        h('i.plan-step-bar', { 'aria-hidden': 'true' }),
        h('span.plan-step-name', last ? t('plan.step.last', { name }) : name),
        h('span.plan-step-amt.num', stepAmount(step, locale)),
        h('span', { class: ['plan-step-target', target.strong ? 'num' : 'faint'] }, target.text));
    };
    return h('ol.plan-steps', { class: 'plan-g-' + group, 'aria-label': label },
      workout.steps.map((item, i) => item.kind === 'repeat'
        ? h('li.plan-rep',
          h('span.plan-rep-n.num', { 'aria-hidden': 'true' }, item.count + '×'),
          h('span.sr-only', t('plan.step.repeat', { n: item.count })),
          h('ol.plan-rep-steps', item.steps.map(s => row(s, true))))
        : row(item, lastRep(workout.steps[i - 1], item), lastRep(workout.steps[i - 1], item))));
  }

  /** 'o 28–32 s/km rychleji' / 'nejvýš o 5 s/km pomaleji': the caption of a paceBasis diff, or '' without one. */
  function diffText(diff) {
    if (!diff || !Number.isFinite(diff.lo) || !Number.isFinite(diff.hi)) return '';
    const lo = Math.min(diff.lo, diff.hi), hi = Math.max(diff.lo, diff.hi);
    if (lo === 0 && hi === 0) return t('plan.basis.diff.same');
    if (hi < 0) return lo === hi ? t('plan.basis.diff.fasterOne', { a: -hi }) : t('plan.basis.diff.faster', { a: -hi, b: -lo });
    if (lo > 0) return lo === hi ? t('plan.basis.diff.slowerOne', { a: lo }) : t('plan.basis.diff.slower', { a: lo, b: hi });
    if (lo === 0) return t('plan.basis.diff.slowerUpTo', { b: hi });
    if (hi === 0) return t('plan.basis.diff.fasterUpTo', { b: -lo });
    return t('plan.basis.diff.around', { a: -lo, b: hi });
  }
  /** "z cíle 20:00 [arrow] 4:00 /km · o 3–10 s/km rychleji" - the formula behind a library pace (the difference from the numbers shown). */
  function basisLine(templateId, d, paced) {
    const b = model.paceBasis(templateId, d.paces, paced);
    if (b.rule === 'test' || b.rule === 'byFeel') return h('p.plan-basis', t('plan.basis.' + (b.rule === 'byFeel' && d.plan ? 'byFeelPlan' : b.rule)));
    const fromKey = b.from === 'goal' ? 'fromGoal' : b.from === 'best' ? 'fromBest' : b.from === 'fitness' ? 'fromFitness' : 'fromGoalPlus';
    const caption = diffText(b.diff);
    return h('p.plan-basis',
      h('span', t('plan.basis.' + fromKey, { time: fmt.duration(b.time) })),
      icons.get('arrow-right', { size: 13, className: 'plan-basis-arrow' }),
      h('span.sr-only', ' ' + t('plan.basis.gives') + ' '),
      h('span.plan-basis-pace', t(b.approx ? 'plan.basis.paceApprox' : 'plan.basis.pace', { pace: fmt.pace(b.pace) })),
      caption ? h('span.plan-basis-sep', { 'aria-hidden': 'true' }, ' · ') : null,
      caption ? h('span', caption) : null);
  }

  /**
   * Day menu: a popover (popovertarget = native toggle, light dismiss, Esc, focus back to the button)
   * with arrow-key navigation. Without the Popover API it falls back to a toggled panel.
   */
  function dayMenu(label, key, items) {
    const id = dom.uid('plan-menu');
    const btn = h('button.icon-btn.icon-btn-sm.plan-day-btn.plan-day-more', {
      type: 'button', 'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': id, dataset: { key }
    }, icons.get('more'));
    const menu = h('div.plan-menu', { role: 'menu', 'aria-label': label, id });
    const entries = items.map(it => h('button.plan-menu-item', { type: 'button', role: 'menuitem', tabindex: '-1' },
      icons.get(it.icon, { size: 16 }), h('span', it.label)));
    menu.append.apply(menu, entries);
    const native = typeof menu.showPopover === 'function';
    // Anchor to the button's right edge; flip above when there is no room below.
    const place = () => {
      const r = btn.getBoundingClientRect();
      const estimate = entries.length * 44 + 10;
      menu.style.right = Math.max(8, root.innerWidth - r.right) + 'px';
      menu.style.left = 'auto';
      if (r.bottom + 4 + estimate > root.innerHeight - 8 && r.top - estimate > 8) {
        menu.style.top = 'auto'; menu.style.bottom = (root.innerHeight - r.top + 4) + 'px';
      } else {
        menu.style.bottom = 'auto'; menu.style.top = (r.bottom + 4) + 'px';
      }
    };
    let open = false, offDoc = null, anchor = null;
    // Fallback only: position: fixed is relative to an ancestor with a transform (the day card keeps one
    // from its entrance animation), so the open menu lives in <body>, where place() is viewport-based.
    const lift = () => {
      if (anchor || !menu.parentNode) return;
      anchor = root.document.createComment('plan-menu');
      menu.parentNode.insertBefore(anchor, menu);
      root.document.body.append(menu);
    };
    const land = () => {
      if (!anchor) return;
      if (anchor.isConnected) anchor.replaceWith(menu); else menu.remove();
      anchor = null;
    };
    const opened = state => {
      open = state;
      btn.setAttribute('aria-expanded', state ? 'true' : 'false');
      btn.classList.toggle('is-open', state);
      if (state) entries[0].focus({ preventScroll: true });
    };
    const hide = refocus => {
      if (!open) return;
      if (native) { try { menu.hidePopover(); } catch (e) { /* already hidden */ } }
      else { menu.hidden = true; land(); opened(false); if (offDoc) offDoc(); }
      if (refocus) btn.focus({ preventScroll: true });
    };
    if (native) {
      menu.setAttribute('popover', 'auto');
      btn.setAttribute('popovertarget', id);
      let hadFocus = false;
      menu.addEventListener('beforetoggle', e => {
        if (e.newState === 'open') place();
        else hadFocus = menu.contains(root.document.activeElement);
      });
      menu.addEventListener('toggle', e => {
        opened(e.newState === 'open');
        if (e.newState !== 'open' && hadFocus && root.document.activeElement !== btn && btn.isConnected) btn.focus({ preventScroll: true });
      });
    } else {
      menu.hidden = true;
      btn.addEventListener('click', () => {
        if (open) { hide(false); return; }
        lift();
        place();
        menu.hidden = false;
        opened(true);
        const onDown = e => { if (!menu.contains(e.target) && !btn.contains(e.target)) hide(false); };
        root.document.addEventListener('pointerdown', onDown, true);
        offDoc = () => { root.document.removeEventListener('pointerdown', onDown, true); offDoc = null; };
      });
    }
    menu.addEventListener('keydown', e => {
      const i = entries.indexOf(root.document.activeElement);
      let next = null;
      if (e.key === 'ArrowDown') next = (i + 1) % entries.length;
      else if (e.key === 'ArrowUp') next = (i - 1 + entries.length) % entries.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = entries.length - 1;
      else if (e.key === 'Escape' && !native) { e.preventDefault(); hide(true); return; }
      else if (e.key === 'Tab') { hide(false); return; }
      if (next !== null) { e.preventDefault(); entries[next].focus(); }
    });
    entries.forEach((el, i) => el.addEventListener('click', () => { hide(false); items[i].run(); }));
    return [btn, menu];
  }

  // ---------------------------------------------------------------- week board

  function weekLabel(offset) {
    if (offset === 0) return t('plan.week.current');
    if (offset === -1) return t('plan.week.previous');
    if (offset === 1) return t('plan.week.next');
    return offset < 0 ? t('plan.week.ago', { n: -offset }) : t('plan.week.ahead', { n: offset });
  }

  function summaryLine(week, ctx) {
    const s = week.summary;
    const parts = [];
    if (s.count) {
      const countText = fmt.count('common.count.runs', s.count);
      const m = countText.match(/^(\S+?) (.+)$/);
      parts.push(m ? h('span', h('b.num.plan-sum-n', m[1]), NB + m[2]) : h('span', countText));
      parts.push(h('span', h('b.num.plan-sum-n', { dataset: { countKm: String(s.distanceKm) } }, fmt.km(s.distanceKm)), h('span.unit', NB + 'km')));
      parts.push(h('span', h('b.num.plan-sum-n', fmt.duration(s.movingSeconds))));
    } else {
      parts.push(h('span', t(week.sunday < ctx.today ? 'plan.week.nonePast' : 'plan.week.none')));
    }
    if (s.plannedCount) parts.push(h('span.plan-sum-plan', t('plan.week.planned', { what: fmt.count('common.count.workouts', s.plannedCount) })));
    const out = [];
    parts.forEach((p, i) => { if (i) out.push(h('span.plan-sum-sep', { 'aria-hidden': 'true' }, '·')); out.push(p); });
    return h('p.plan-week-sum', { 'aria-live': 'polite' }, out);
  }

  function runBlock(run, day, ctx) {
    const what = runWhat(run);
    const pace = run.distance > 0 ? run.movingSeconds / run.distance : null;
    const multi = day.runs.length > 1;
    return h('button.plan-run', {
      type: 'button', 'aria-label': t('plan.day.openRun', { what: charts.typeLabel(run.type) + ', ' + what }),
      dataset: { key: 'plan-run:' + run.id },
      onClick: () => app.dialogs.open('run', { mode: 'edit', runId: run.id })
    },
    ctx.components.create('typeTag', { type: run.type }),
    h('span.plan-run-main', kmVal(run.distance * 1000), h('span.plan-run-sep', { 'aria-hidden': 'true' }, '·'), h('span.num', fmt.duration(run.movingSeconds))),
    !multi && pace ? h('span.plan-run-pace', dom.val(fmt.pace(pace), '/km')) : null);
  }

  function engineBlock(day, ctx) {
    const d = ctx.derived, nr = day.engine;
    const w = d.nextWorkout && d.nextRun && d.nextRun.date === day.date ? d.nextWorkout : null;
    const name = w ? fmt.typo(w.name) : t('plan.day.suggested');
    const detail = nr.returnAfterBreak
      ? dom.val(String(nr.durationMax || nr.durationMin || 30), 'min')
      : kmVal(nr.distanceKm * 1000);
    const inner = [
      h('span.plan-item-title', h('i.dot.dot-easy', { 'aria-hidden': 'true' }), h('span.plan-item-name', name)),
      h('span.plan-item-main', detail),
      nr.paceFast && nr.paceSlow ? h('span.plan-item-pace', rangeVal({ fast: nr.paceFast, slow: nr.paceSlow })) : null
    ];
    return h('div.plan-item.plan-item-engine',
      w ? h('button.plan-item-open', { type: 'button', 'aria-label': t('plan.day.openPlan', { name }), dataset: { key: 'plan-eng:' + day.date }, onClick: () => openExport({ workout: w, date: day.date }) }, inner)
        : h('div.plan-item-open', inner));
  }

  function sessionBlock(day, ctx, faded) {
    const entry = day.session;
    const name = sessionName(entry);
    const tpl = entry.template;
    const stats = entry.workout ? model.workoutStats(entry.workout, ctx.derived.paces || ctx.derived.estimatePaces) : null;
    const group = groupOfTemplate(entry.templateId);
    return h('div.plan-item.plan-item-session', { class: faded ? 'is-faded' : null },
      h('button.plan-item-open', {
        type: 'button', 'aria-label': t('plan.day.openPlan', { name }), dataset: { key: 'plan-ses:' + day.date }, disabled: !entry.workout,
        onClick: () => openExport({ workout: entry.workout, date: day.date, templateId: entry.templateId })
      },
      h('span.plan-item-title', h('i', { class: 'dot dot-' + group, 'aria-hidden': 'true' }), h('span.plan-item-name', name)),
      stats && stats.target && stats.target.fast ? h('span.plan-item-pace', rangeVal(stats.target)) : null,
      faded ? h('span.plan-item-state', t('plan.day.missed')) : null),
      tpl || entry.workout ? h('button.icon-btn.icon-btn-sm.plan-item-x', {
        type: 'button', 'aria-label': t('plan.day.remove', { name }), title: t('plan.day.remove', { name }),
        dataset: { key: 'plan-x:' + day.date },
        onClick: () => unschedule(entry, 'plan-day:' + day.date)
      }, icons.get('x', { size: 14 })) : null);
  }

  /** What a session is measured by: minutes for walk-to-run and the talk test (their kilometres are only an estimate), else km. */
  function timedSession(session) { return !!session && (session.type === 'runWalk' || session.type === 'talkTest') && session.plannedMinutes > 0; }
  function amountOf(session, stats) {
    if (timedSession(session)) return dom.val(String(Math.round(session.plannedMinutes)), 'min');
    return stats && stats.distance ? approx(kmVal(stats.distance.meters), stats.distance.approx) : null;
  }

  /** A plan session on a day without a run: name, main target, status; opens the workout sheet. */
  function planSessionBlock(day, session, ctx) {
    const name = sessionTitle(session);
    const group = sessionGroup(session);
    const stats = model.sessionStats(session);
    const st = day.planStatus;
    return h('div.plan-item.plan-item-plan', { class: [day.status === 'missed' || day.doneOn ? 'is-faded' : null, session.softened ? 'is-soft' : null] },
      h('button.plan-item-open', {
        type: 'button', 'aria-label': t('plan.day.openPlan', { name }), dataset: { key: 'plan-pl:' + day.date }, disabled: !session.workout,
        onClick: () => openExport({ workout: session.workout, date: day.date })
      },
      h('span.plan-item-title', h('i', { class: 'dot dot-' + group, 'aria-hidden': 'true' }), h('span.plan-item-name', name)),
      stats && stats.target ? h('span.plan-item-pace', rangeVal(stats.target))
        : amountOf(session, stats) ? h('span.plan-item-main', amountOf(session, stats)) : null,
      day.doneOn ? h('span.plan-item-state', icons.get('check', { size: 12 }), ' ' + t('plan.day.doneOn', { date: fmt.date(day.doneOn, 'dayMonth') }))
        : day.status === 'missed' ? h('span.plan-item-state', t('plan.status.missed')) : (st && st !== 'planned' && st !== 'today' && has('plan.status.' + st) ? h('span.plan-item-state', t('plan.status.' + st)) : null)));
  }

  function dayCell(day, ctx) {
    const dateLabel = fmt.date(day.date, 'short');
    const cls = ['plan-day', 'is-' + day.status, day.isToday && 'is-today', !day.isRunDay && 'is-off', day.date === flashDate && 'is-new'];
    let badge = null;
    if (day.status === 'done') badge = h('span.plan-day-check.pop', { title: t('plan.day.done') }, icons.get('check', { size: 13 }), h('span.sr-only', t('plan.day.done')));
    else if (day.isToday) badge = h('span.plan-day-tag.plan-tag-today', t('plan.day.today'));
    else if (day.status === 'planned' || day.status === 'session') badge = h('span.plan-day-tag.plan-tag-plan', t('plan.day.plan'));

    const ps = day.plan && day.plan.session && !day.session ? day.plan.session : null;
    const body = [];
    if (day.runs.length) {
      day.runs.forEach(r => body.push(runBlock(r, day, ctx)));
      if (day.session) body.push(h('span.plan-day-note.truncate', t('plan.day.planNote', { name: sessionName(day.session) })));
      else if (ps) body.push(h('span.plan-day-note.truncate', t('plan.day.planNote', { name: sessionTitle(ps) })));
      if (ps && day.planStatus && day.planStatus !== 'done' && has('plan.status.' + day.planStatus)) body.push(h('span', { class: 'plan-day-st is-' + day.planStatus }, t('plan.status.' + day.planStatus)));
    } else if (day.session) body.push(sessionBlock(day, ctx, day.status === 'missed'));
    else if (ps) body.push(planSessionBlock(day, ps, ctx));
    else if (day.engine) body.push(engineBlock(day, ctx));
    else {
      const key = { rest: 'rest', unlogged: 'unlogged', today: 'runDay', open: 'runDay' }[day.status] || 'runDay';
      body.push(h('span.plan-day-state', noteText(day.planNote) || t('plan.day.' + key)));
    }

    const actions = [];
    if (day.canLog) {
      const label = t('plan.day.log', { date: dateLabel });
      actions.push(ps ? h('button.icon-btn.icon-btn-sm.plan-day-btn.plan-day-add', {
        type: 'button', 'aria-label': label, title: label, dataset: { key: 'plan-add:' + day.date }, onClick: () => openLog(day.date, model.sessionPrefill(ps))
      }, icons.get('plus', { size: 16 })) : h('button.icon-btn.icon-btn-sm.plan-day-btn.plan-day-add', {
        type: 'button', 'aria-label': label, title: label, dataset: { action: 'log-run', date: day.date, key: 'plan-add:' + day.date }
      }, icons.get('plus', { size: 16 })));
    }
    if (ps && !day.runs.length && !day.isPast && !day.doneOn) {
      const name = sessionTitle(ps);
      const race = ps.type === 'race';      // the goal race is the runner's own event: never moved, shortened or skipped here
      const items = race ? [] : [{ icon: 'x', label: t('plan.menu.skip'), run: () => override('skip', day.date, name) }];
      if (!race && ps.type !== 'tuneUp') items.unshift({ icon: 'calendar', label: t('plan.menu.move'), run: () => openMove(day, ps) });
      if (ps.key && !race) items.push({ icon: 'minus', label: t('plan.menu.easier'), run: () => override('easy', day.date, name) });
      if (ps.workout) items.push({ icon: 'watch', label: t('plan.menu.toWatch'), run: () => openExport({ workout: ps.workout, date: day.date }) });
      if (items.length) actions.push.apply(actions, dayMenu(t('plan.day.menu', { date: dateLabel }), 'plan-week-day:' + day.date, items));
    } else if (day.canAddAnother) {
      const items = day.runs.map(r => ({ icon: 'edit', label: t('plan.day.editRun', { what: runWhat(r) }), run: () => app.dialogs.open('run', { mode: 'edit', runId: r.id }) }));
      items.push({ icon: 'plus', label: t('plan.day.addAnother'), run: () => openLog(day.date) });
      actions.push.apply(actions, dayMenu(t('plan.day.menu', { date: dateLabel }), 'plan-menu:' + day.date, items));
    }

    if (ps) cls.push('has-plan', ps.key && 'is-key');
    return h('li', { class: cls, dataset: { date: day.date, key: 'plan-day:' + day.date }, tabindex: '-1' },
      h('div.plan-day-head',
        h('span.plan-day-wd', { 'aria-hidden': 'true' }, I18n.t('common.weekdayShort.' + day.weekday)),
        h('span.plan-day-num.num', { 'aria-hidden': 'true' }, fmt.date(day.date, 'dayMonth').split(NB)[0]),
        h('span.sr-only', fmt.date(day.date, 'long')),
        badge),
      h('div.plan-day-body', body),
      actions.length ? h('div.plan-day-actions', actions) : null);
  }

  function weekBoard(ctx) {
    const d = ctx.derived;
    const mat = model.activePlan(ctx.state) && d.plan && Array.isArray(d.plan.weeks) ? d.plan : null;
    const stored = ctx.state && ctx.state.training && ctx.state.training.plan;
    const since = model.trackingSince(d.runs, stored && stored.createdAt, ctx.today);
    const week = model.weekView(d.runs, { todayKey: ctx.today, profile: d.profile, nextRun: d.nextRun, planned: d.planned, offset: weekOffset, plan: mat, since });
    const sameYear = week.monday.slice(0, 4) === ctx.today.slice(0, 4) && week.sunday.slice(0, 4) === ctx.today.slice(0, 4);
    const range = sameYear ? fmt.weekRange(week.monday, week.sunday) : root.VeyvoFormat.weekRange(week.monday, week.sunday, { year: true }).replace(/ /g, NB);
    const latestOffset = d.latestRun ? model.clampOffset(model.weekOffsetOf(d.latestRun.date, ctx.today)) : null;
    const go = (offset, dir) => { weekOffset = model.clampOffset(offset); weekSlide = dir; app.refresh(); };
    // aria-disabled (not disabled) keeps keyboard focus on the button after the week changes.
    const navBtn = (spec, props, off, run, child) => h(spec, Object.assign({
      type: 'button', 'aria-disabled': off ? 'true' : null, onClick: () => { if (!off) run(); }
    }, props), child);

    const nav = h('div.plan-week-nav', { role: 'group', 'aria-label': t('plan.week.nav') },
      navBtn('button.icon-btn.plan-nav-step', { 'aria-label': t('plan.week.prev'), title: t('plan.week.prev'), dataset: { key: 'plan-week-prev' } },
        weekOffset <= -model.WEEK_LIMIT, () => go(weekOffset - 1, -1), icons.get('chevron-left')),
      navBtn('button.btn.btn-sm.btn-ghost.plan-nav-txt', { dataset: { key: 'plan-week-now' } },
        weekOffset === 0, () => go(0, weekOffset > 0 ? -1 : 1), t('plan.week.thisWeek')),
      navBtn('button.btn.btn-sm.btn-ghost.plan-nav-txt', { dataset: { key: 'plan-week-latest' } },
        latestOffset === null || latestOffset === weekOffset, () => go(latestOffset, latestOffset < weekOffset ? -1 : 1), t('plan.week.latest')),
      navBtn('button.icon-btn.plan-nav-step', { 'aria-label': t('plan.week.following'), title: t('plan.week.following'), dataset: { key: 'plan-week-next' } },
        weekOffset >= model.WEEK_LIMIT, () => go(weekOffset + 1, 1), icons.get('chevron-right')));

    const list = h('ol.plan-days', { class: ctx.animate && !weekSlide ? 'stagger' : null, 'aria-label': t('plan.week.days', { range }) },
      week.days.map(day => dayCell(day, ctx)));

    const pw = week.plan;
    let planLine = null;
    if (pw) {
      const tags = [h('span.chip.chip-sm.chip-cool', t('plan.plan.week', { n: pw.index + 1, phase: phaseName(pw.phase) }))];
      if (pw.kind && pw.kind !== 'build' && has('plan.kind.' + pw.kind)) tags.push(h('span.chip.chip-sm', { class: pw.kind === 'race' ? 'chip-accent' : null }, t('plan.kind.' + pw.kind)));
      if (pw.tuneUp) tags.push(h('span.chip.chip-sm.chip-warn', t('plan.kind.tuneUp')));
      const target = pw.targetKm != null
        ? h('span.plan-week-target', fmt.typo(t('plan.target.line', { target: fmt.km(pw.targetKm), done: fmt.km(pw.doneKm || 0) })))
        : (pw.phase === 'walkToRun' ? h('span.plan-week-target', t('plan.target.walk')) : null);
      const reasons = pw.reasons.map(reasonText).filter(Boolean);
      planLine = h('div.plan-week-plan', { 'aria-live': 'polite' },
        h('div.plan-week-tags', tags, target),
        reasons.length ? h('ul.plan-week-why', { 'aria-label': t('plan.target.why') }, reasons.map(r => h('li', r))) : null);
    }
    const board = h('section.plan-week', { 'aria-labelledby': 'plan-week-title' },
      h('div.plan-week-head',
        h('div.plan-week-titles',
          h('h2.sec-title#plan-week-title', weekLabel(week.offset)),
          h('span.plan-week-range.num', range),
          summaryLine(week, ctx)),
        nav),
      planLine,
      list);
    return board;
  }

  // ---------------------------------------------------------------- next workout

  function statCell(label, value) {
    return h('div.plan-stat', h('span.plan-stat-label', label), h('span.plan-stat-value', value));
  }

  function nextCard(ctx) {
    const d = ctx.derived;
    const head = extra => h('div.plan-next-head', h('span.eyebrow', t('plan.next.eyebrow')), extra);
    // A library session scheduled before the engine's run (or while it says rest) is the next workout:
    // derived.nextSession is what home and the nav badge show, so the panel follows it.
    const early = d.nextSession && d.nextSession.source === 'planned' && d.nextSession.workout ? d.nextSession : null;

    if (!early && (!d.nextRun || (!d.nextWorkout && d.nextRun.kind !== 'rest'))) {
      return h('article.card.card-pad-lg.card-raised.card-signal.plan-next.plan-next-empty',
        head(null),
        h('h2.plan-next-title', t('plan.next.emptyTitle')),
        h('p.plan-next-desc', t('plan.next.emptyText')),
        h('div.btn-row.plan-next-actions',
          h('button.btn.btn-primary', { type: 'button', dataset: { action: 'log-run', key: 'plan-first-run' } }, icons.get('plus'), t('plan.next.emptyAction'))));
    }

    if (!early && d.nextRun.kind === 'rest') {
      const lr = d.latestRun;
      return h('article.card.card-pad-lg.card-raised.card-signal.plan-next.plan-next-rest',
        head(h('span.chip.chip-warn', icons.get('moon'), t('plan.next.restTitle'))),
        h('h2.plan-next-title', t('plan.next.restTitle')),
        h('p.plan-next-desc', t('plan.next.restText', { date: lr ? shortDate(lr.date) : '', effort: lr && lr.effort != null ? lr.effort : 10 })));
    }

    const nr = early ? Object.assign({}, d.nextRun || { kind: 'easy' }, { kind: 'easy', date: early.date }) : d.nextRun;
    const w = early ? early.workout : d.nextWorkout;
    const session = early ? early.planned : (d.planned.find(p => p.date === nr.date && p.workout) || null);
    const templateId = session ? session.templateId : null;
    const group = templateId ? groupOfTemplate(templateId) : 'easy';
    const stats = model.workoutStats(w, d.paces || d.estimatePaces);
    const isToday = nr.date === ctx.today;

    const chips = [
      !nr.date ? null : isToday ? h('span.chip.chip-accent', t('plan.next.today')) : h('span.chip', fmt.relDay(nr.date, ctx.today)),
      session ? h('span.chip.chip-plan', t('plan.next.fromLibrary')) : null
    ];

    const statsRow = h('div.plan-next-stats',
      stats && stats.distance ? statCell(t('plan.next.distance'), approx(kmVal(stats.distance.meters), stats.distance.approx)) : null,
      stats && stats.time ? statCell(t('plan.next.duration'), approx(durationVal(stats.time.seconds), stats.time.approx)) : null,
      statCell(t('plan.next.target'), stats && stats.target && stats.target.fast
        ? rangeVal(stats.target)
        : h('span.plan-stat-text', stats && stats.target && stats.target.label ? t('plan.next.allOut') : t('plan.next.byFeel'))));

    let advice = null;
    if (d.recoveryAdvice) {
      const a = d.recoveryAdvice;
      advice = ctx.components.create('callout', {
        kind: 'warn', icon: 'warning', title: t('plan.next.adviceTitle'),
        text: isToday
          ? t('plan.next.adviceToday', { fatigue: a.fatigue != null ? a.fatigue : '–', soreness: a.soreness != null ? a.soreness : '–' })
          : t('plan.next.adviceLater', { fatigue: a.fatigue != null ? a.fatigue : '–', soreness: a.soreness != null ? a.soreness : '–', date: fmt.date(nr.date, 'dayMonth') })
      });
      advice.classList.add('plan-advice');
      advice.setAttribute('role', 'status');
    }

    let basis;
    if (session) basis = t('plan.next.basisLibrary');
    else if (d.latestRun) {
      const lr = d.latestRun;
      basis = lr.effort != null
        ? t('plan.next.basisEffort', { date: shortDate(lr.date), distance: fmt.kmUnit(lr.distance), effort: lr.effort })
        : t('plan.next.basisRun', { date: shortDate(lr.date), distance: fmt.kmUnit(lr.distance) });
    }

    const prefill = model.prefill({ templateId, nextRun: nr, stats });
    const actions = h('div.btn-row.plan-next-actions',
      h('button.btn.btn-primary', { type: 'button', dataset: { key: 'plan-next-watch' }, onClick: () => openExport({ workout: w, date: nr.date, templateId }) },
        icons.get('watch'), t('plan.next.toWatch')),
      h('button.btn.btn-secondary', { type: 'button', dataset: { key: 'plan-next-log' }, onClick: () => openLog(model.logDate(nr.date, ctx.today), prefill) },
        icons.get('edit'), t('plan.next.logResult')));

    return h('article.card.card-pad-lg.card-raised.card-signal.plan-next', { class: advice ? 'has-advice' : null, 'aria-labelledby': 'plan-next-title' },
      head(h('span.plan-next-chips', chips)),
      h('div.plan-next-grid',
        h('div.plan-next-info',
          nr.date ? h('p.plan-next-date', fmt.date(nr.date, 'long')) : null,
          h('h2.plan-next-title#plan-next-title', fmt.typo(w.name)),
          // A library session's description repeats its steps (listed on the right), so show its purpose.
          session ? h('p.plan-next-desc', t('plan.library.purpose.' + templateId)) : (w.description ? h('p.plan-next-desc', fmt.typo(w.description)) : null),
          statsRow,
          advice,
          actions,
          basis ? h('p.plan-next-basis', basis) : null),
        h('div.plan-next-plan',
          w.steps.length > 1 || w.steps.some(x => x.kind === 'repeat') ? profile(w, d, group) : null,
          stepList(w, ctx, group, t('plan.next.steps')),
          stats && stats.target && stats.target.fast ? paceContextNode(stats.target, d, group) : null)));
  }

  // ---------------------------------------------------------------- side: running days + upcoming

  function availabilityCard(ctx) {
    const d = ctx.derived;
    const days = model.runDays(d.profile);
    const on = days.length ? days : [0, 1, 2, 3, 4, 5, 6];
    const names = on.map(i => I18n.t('common.weekdayShort.' + i)).join(', ');
    return h('section.card.card-pad.plan-avail', { 'aria-labelledby': 'plan-avail-title' },
      h('div.card-head',
        h('h2.card-title#plan-avail-title', t('plan.availability.line', { days: names })),
        h('div.card-end', h('button.btn.btn-sm.btn-ghost.plan-avail-edit', {
          type: 'button', dataset: { action: 'settings', section: 'profile', key: 'plan-avail-edit' }, 'aria-label': t('plan.availability.editLabel')
        }, icons.get('edit'), t('plan.availability.edit')))),
      h('ul.plan-avail-days', { 'aria-label': t('plan.availability.title') },
        [0, 1, 2, 3, 4, 5, 6].map(i => h('li', {
          class: ['plan-avail-day', on.indexOf(i) >= 0 && 'is-on', i === root.VeyvoRuns.weekdayIndex(ctx.today) && 'is-today'],
          title: t(on.indexOf(i) >= 0 ? 'plan.availability.on' : 'plan.availability.off', { day: I18n.t('common.weekdayLong.' + i) })
        }, h('span', { 'aria-hidden': 'true' }, I18n.t('common.weekdayMin.' + i)),
        h('span.sr-only', t(on.indexOf(i) >= 0 ? 'plan.availability.on' : 'plan.availability.off', { day: I18n.t('common.weekdayLong.' + i) }))))),
      h('p.plan-avail-explain', t('plan.availability.explain')));
  }

  function upcomingCard(ctx) {
    const d = ctx.derived;
    const list = d.planned.filter(p => p.date >= ctx.today).slice(0, 8);
    const body = list.length
      ? h('ul.plan-up-list', list.map(p => {
        const name = sessionName(p);
        const stats = p.workout ? model.workoutStats(p.workout, d.paces || d.estimatePaces) : null;
        const group = groupOfTemplate(p.templateId);
        return h('li.plan-up-row', { dataset: { key: 'plan-up:' + p.date }, tabindex: '-1' },
          h('div.plan-up-date', h('span.plan-up-wd', I18n.t('common.weekdayShort.' + root.VeyvoRuns.weekdayIndex(p.date))), h('span.num', fmt.date(p.date, 'dayMonth'))),
          h('div.plan-up-main',
            h('span.plan-up-name', h('i', { class: 'dot dot-' + group, 'aria-hidden': 'true' }), h('span.truncate', name)),
            h('span.plan-up-sub', fmt.relDay(p.date, ctx.today), stats && stats.target && stats.target.fast ? [h('span.plan-sum-sep', { 'aria-hidden': 'true' }, '·'), rangeVal(stats.target)] : null)),
          h('div.plan-up-actions',
            p.workout ? h('button.icon-btn.icon-btn-sm', {
              type: 'button', 'aria-label': t('plan.library.toWatchLabel', { name }), title: t('plan.library.toWatchLabel', { name }), dataset: { key: 'plan-up-watch:' + p.date },
              onClick: () => openExport({ workout: p.workout, date: p.date, templateId: p.templateId })
            }, icons.get('watch', { size: 16 })) : null,
            h('button.icon-btn.icon-btn-sm', {
              type: 'button', 'aria-label': t('plan.day.remove', { name }), title: t('plan.day.remove', { name }), dataset: { key: 'plan-up-x:' + p.date },
              onClick: () => unschedule(p, 'plan-up-title')
            }, icons.get('x', { size: 16 }))));
      }))
      : h('p.plan-up-empty', t('plan.upcoming.empty'));
    return h('section.card.card-pad.plan-up', { 'aria-labelledby': 'plan-up-title' },
      h('div.card-head', h('h2.card-title#plan-up-title', { tabindex: '-1', dataset: { key: 'plan-up-title' } }, t('plan.upcoming.title')),
        list.length ? h('span.badge-count', String(list.length)) : null),
      body);
  }

  // ---------------------------------------------------------------- library

  function libraryCard(tpl, i, ctx) {
    const d = ctx.derived;
    const name = templateName(tpl);
    const group = groupOfTemplate(tpl.id);
    const stats = model.workoutStats(tpl.workout, d.paces || d.estimatePaces);
    // all-out only after the health questions (a valid "no" to all seven)
    const locked = model.lockOf(tpl.id, d.testAdvice);
    const upcoming = d.planned.filter(p => p.templateId === tpl.id && p.date >= ctx.today);
    let lines = [];
    try { lines = Workouts.toLines(tpl.workout, ctx.locale); } catch (e) { lines = []; }

    let paceNode;
    if (stats && stats.target && stats.target.fast) paceNode = rangeVal(stats.target, 'plan-tpl-pace-v');
    else paceNode = h('span.plan-tpl-pace-txt', t(tpl.id === 'test5k' ? 'plan.next.allOut' : 'plan.next.byFeel'));

    const est = [];
    if (stats && stats.distance) est.push(approx(kmVal(stats.distance.meters), stats.distance.approx));
    if (stats && stats.time) est.push(approx(durationVal(stats.time.seconds), stats.time.approx));

    return h('article.card.card-pad.plan-tpl', { class: ['plan-g-' + group, ctx.animate && 'reveal'], style: { '--i': String(i) }, dataset: { tpl: tpl.id }, 'aria-labelledby': 'plan-tpl-' + tpl.id },
      h('div.plan-tpl-head',
        ctx.components.create('typeTag', { type: model.runTypeOf(tpl.id) }),
        upcoming.length ? h('span.chip.chip-plan.chip-sm', icons.get('calendar-check'), t('plan.library.scheduledOn', { date: shortDate(upcoming[0].date) })) : null),
      h('h3.plan-tpl-name#plan-tpl-' + tpl.id, name),
      h('p.plan-tpl-purpose', t('plan.library.purpose.' + tpl.id)),
      h('div.plan-tpl-pace', paceNode, est.length ? h('span.plan-tpl-est', est.map((n, k) => k ? [h('span.plan-sum-sep', { 'aria-hidden': 'true' }, '·'), n] : n)) : null),
      basisLine(tpl.id, d, tpl.paced),
      tpl.workout.steps.length > 1 ? profile(tpl.workout, d, group, { small: true, animate: ctx.animate }) : null,
      lines.length ? h('ul.plan-tpl-lines', { 'aria-label': t('plan.library.steps', { name }) }, lines.map(l => h('li', fmt.typo(l)))) : null,
      locked ? h('div.plan-tpl-foot.plan-tpl-lock',
        h('p.plan-basis', icons.get('info', { size: 14 }), h('span', t('plan.library.locked.' + locked))),
        locked === 'screening' && h('button.btn.btn-sm.btn-secondary', { type: 'button', dataset: { key: 'plan-tpl-health' }, onClick: () => app.dialogs.open('planSetup', { reason: 'screening' }) }, icons.get('checklist'), t('plan.library.testQuestions')) || null)
      : h('div.plan-tpl-foot',
        h('button.btn.btn-sm.btn-secondary', {
          type: 'button', 'aria-label': t('plan.library.toWatchLabel', { name }), dataset: { key: 'plan-tpl-watch:' + tpl.id },
          onClick: () => openExport({ workout: tpl.workout, templateId: tpl.id })
        }, icons.get('watch'), t('plan.library.toWatch')),
        h('button.btn.btn-sm.btn-outline', {
          type: 'button', 'aria-label': t('plan.library.scheduleLabel', { name }), 'aria-haspopup': 'dialog', dataset: { key: 'plan-tpl-plan:' + tpl.id },
          onClick: () => openSchedule(tpl)
        }, icons.get('calendar-plus'), t('plan.library.schedule'))));
  }

  function librarySub(paces, d) {
    if (d && d.fitness && d.fitness.accepted) return 'plan.library.subFitness';
    if (!paces || !paces.basis) return d && d.plan ? 'plan.library.subPlan' : 'plan.library.subByFeel';
    if (paces.basis.best5kSeconds && paces.basis.targetSeconds) return 'plan.library.sub';
    return paces.basis.best5kSeconds ? 'plan.library.subBest' : 'plan.library.subGoal';
  }

  function librarySection(ctx) {
    const d = ctx.derived;
    const list = model.libraryFor(d.library, { advice: d.testAdvice, safety: d.safety });
    const beginner = !!d.testAdvice && d.testAdvice.reasons.indexOf('beginner') >= 0;
    return h('section.plan-lib', { 'aria-labelledby': 'plan-lib-title' },
      h('div.sec-head',
        h('h2.sec-title#plan-lib-title', t('plan.library.title')),
        h('span.sec-sub', t(librarySub(d.paces, d)))),
      list.length < d.library.length && (beginner || d.safety.doctor) ? h('p.plan-lib-note', icons.get('info', { size: 14 }), h('span', t(beginner ? 'plan.library.limitedBeginner' : 'plan.library.limitedDoctor'))) : null,
      h('div.plan-lib-grid', list.map((tpl, i) => libraryCard(tpl, i, ctx))));
  }

  // ---------------------------------------------------------------- schedule dialog

  function openSchedule(tpl) {
    const d = app.derived();
    const today = app.today();
    const name = templateName(tpl);
    const pick = model.scheduleCandidates(today, { profile: d.profile, planned: d.planned, nextRun: d.nextRun, runs: d.runs });
    let selected = pick.preferred;
    let dlg = null;
    let afterClose = null;   // runs once the dialog is gone (the page is inert while it is open)

    const note = h('p.plan-pick-note', { 'aria-live': 'polite' });
    const error = h('p.field-error', { role: 'alert', hidden: true });
    const lead = pick.days[0].weekday;
    const buttons = pick.days.map((c, i) => {
      const flags = [t(c.isRunDay ? 'plan.schedule.runDay' : 'plan.schedule.restDay')];
      if (c.session) flags.push(t('plan.schedule.hasSession', { name: sessionName(c.session) }));
      else if (c.isEngine) flags.push(t('plan.schedule.suggested'));
      if (c.hasRun) flags.push(t('plan.schedule.hasRun'));
      return h('button.plan-pick-day', {
        type: 'button', role: 'radio', 'aria-checked': 'false', tabindex: '-1',
        class: [c.isRunDay && 'is-run', !c.isRunDay && 'is-off', c.session && 'has-session', c.isEngine && !c.session && 'has-engine', c.isToday && 'is-today'],
        style: i === 0 ? { gridColumnStart: String(lead + 1) } : null,
        'aria-label': fmt.date(c.date, 'long') + ', ' + flags.join(', '),
        dataset: { key: 'plan-pick:' + c.date }
      },
      h('span.plan-pick-num.num', fmt.date(c.date, 'dayMonth').split(NB)[0]),
      h('span.plan-pick-mark', { 'aria-hidden': 'true' }));
    });
    const grid = h('div.plan-pick', { role: 'radiogroup', 'aria-label': t('plan.schedule.grid') },
      [0, 1, 2, 3, 4, 5, 6].map(i => h('span.plan-pick-wd', { 'aria-hidden': 'true' }, I18n.t('common.weekdayMin.' + i))),
      buttons);

    function paint(focus) {
      buttons.forEach((b, i) => { b.setAttribute('aria-checked', i === selected ? 'true' : 'false'); b.tabIndex = i === selected ? 0 : -1; });
      const c = pick.days[selected];
      const bits = [h('b', fmt.date(c.date, 'long'))];
      const why = [];
      if (c.session) why.push(t('plan.schedule.replaces', { name: sessionName(c.session) }));
      else if (c.isEngine) why.push(t('plan.schedule.overrides'));
      if (!c.isRunDay) why.push(t('plan.schedule.onRest'));
      if (c.hasRun) why.push(t('plan.schedule.ranAlready'));
      if (why.length) bits.push(' ', why.join(' '));
      note.replaceChildren.apply(note, bits);
      note.classList.toggle('is-warn', !!(c.session || !c.isRunDay || c.hasRun));
      error.hidden = true;
      if (focus) buttons[selected].focus();
    }
    buttons.forEach((b, i) => b.addEventListener('click', () => { selected = i; paint(false); }));
    grid.addEventListener('keydown', e => {
      const map = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 };
      let next = null;
      if (map[e.key] !== undefined) next = selected + map[e.key];
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = buttons.length - 1;
      if (next === null) return;
      e.preventDefault();
      selected = Math.max(0, Math.min(buttons.length - 1, next));
      paint(true);
    });

    const already = d.planned.filter(p => p.templateId === tpl.id && p.date >= today);
    const alreadyBox = already.length ? h('div.plan-pick-already',
      h('span.plan-pick-already-t', t('plan.schedule.already')),
      h('ul', already.map(p => h('li',
        h('span.num', fmt.date(p.date, 'short')),
        h('button.btn.btn-sm.btn-ghost', {
          type: 'button', 'aria-label': t('plan.schedule.removeLabel', { date: fmt.date(p.date, 'long') }),
          onClick: () => { afterClose = () => unschedule(p, 'plan-tpl-plan:' + tpl.id); if (dlg) dlg.close(false); }
        }, icons.get('x', { size: 14 }), t('plan.schedule.remove')))))) : null;

    const cancel = h('button.btn.btn-secondary', { type: 'button' }, t('common.button.cancel'));
    const ok = h('button.btn.btn-primary', { type: 'button' }, icons.get('calendar-plus'), t('plan.schedule.confirm'));
    dlg = app.dialogs.create({
      title: t('plan.schedule.title'), eyebrow: name, size: 'sm', kind: 'modal', className: 'plan-sched',
      body: [h('p.plan-pick-hint', t('plan.schedule.hint')), grid,
        h('ul.plan-pick-legend', { 'aria-hidden': 'true' },
          ['run', 'session', 'engine', 'today'].map(k => h('li', h('i', { class: 'plan-lg-' + k }), t('plan.schedule.legend.' + k)))),
        note, error, alreadyBox],
      actions: [cancel, ok],
      initialFocus: buttons[selected],
      onClose: () => { const run = afterClose; afterClose = null; if (run) run(); }
    });
    cancel.addEventListener('click', () => dlg.close(false));
    ok.addEventListener('click', () => {
      const c = pick.days[selected];
      // render: false - the page re-renders after the close animation, when focus can return to it.
      const r = app.update(s => Store.schedulePlanned(s, { date: c.date, templateId: tpl.id }, { today: app.today() }), {
        reason: 'plan-schedule', toast: t('plan.toast.scheduled', { date: fmt.date(c.date, 'dayMonth'), name }), undo: true, render: false
      });
      if (!r.ok) {
        error.replaceChildren(icons.get('warning'), h('span', (r.errors || []).map(code => t('store.error.' + code)).join(' ') || t('ui.errors.unknown')));
        error.hidden = false;
        return;
      }
      afterClose = () => {
        flashDate = c.date;
        weekOffset = model.clampOffset(model.weekOffsetOf(c.date, app.today()));
        weekSlide = 0;
        pendingFocus = 'plan-tpl-plan:' + tpl.id;
        app.refresh();
      };
      dlg.close(true);
    });
    paint(false);
    return dlg;
  }

  // ---------------------------------------------------------------- 0.6 plan sections (docs/plan-engine.md, spec §3.3)

  const Planner = () => root.VeyvoPlanner || null;
  const Format = root.VeyvoFormat;
  const REALISM_CHIP = { realistic: 'chip-good', ambitious: 'chip-warn', unrealistic: 'chip-danger' };
  let bands = [];              // [host, draw] of this render: drawn at their real width once mounted
  let mounts = [];
  let flashPaces = false;      // motion.flash on the paces card after an accepted proposal

  function fmtScore(v) { return typeof v === 'number' && Number.isFinite(v) ? fmt.number(Math.round(v * 10) / 10, { minDecimals: 1, maxDecimals: 1 }) : Format.EMPTY; }
  function dispParams(p) { return model.displayParams(p, k => fmt.date(k, 'dayMonth'), v => fmt.number(v, { maxDecimals: 1 })); }
  function has(key) { return I18n.has(key); }
  function phaseName(phase) {
    if (has('planner.phase.' + phase)) return t('planner.phase.' + phase);
    return has('plan.phase.' + phase) ? t('plan.phase.' + phase) : String(phase || '');
  }
  function reasonText(r) {
    if (!r || !r.code || !has('planner.reason.' + r.code)) return null;
    return fmt.typo(t('planner.reason.' + r.code, dispParams(r.params)));
  }
  function upFirst(text) { return text.charAt(0).toLocaleUpperCase() + text.slice(1); }
  function sessionTitle(session) {
    if (!session) return '';
    if (session.workout && session.workout.name) return fmt.typo(session.workout.name);
    if (session.nameKey && has(session.nameKey)) return fmt.typo(t(session.nameKey, dispParams(session.params)));
    return has('plan.session.' + session.type) ? t('plan.session.' + session.type) : String(session.type || '');
  }
  function sessionPurpose(session) {
    const key = 'planner.session.' + session.type + '.purpose';
    return has(key) ? fmt.typo(t(key, dispParams(session.params))) : (session.workout && session.workout.description ? fmt.typo(session.workout.description) : null);
  }
  function sessionGroup(session) { return charts.groupOf(session && session.runType ? session.runType : 'easy'); }
  function runWhatText(run) {
    if (!run) return null;
    const p = { type: charts.typeLabel(run.type), distance: fmt.kmUnit(run.distance, { trim: true }), time: fmt.duration(run.movingSeconds), date: fmt.date(run.date, 'dayMonth') };
    return fmt.typo(t(run.type === 'test5k' ? 'plan.what.test' : 'plan.what.run', p));
  }
  /** "Závod 10 km za 49:00" without the date. */
  function runPlainText(run) {
    if (!run) return null;
    return fmt.typo(t(run.type === 'test5k' ? 'plan.what.testPlain' : 'plan.what.runPlain', { type: charts.typeLabel(run.type), distance: fmt.kmUnit(run.distance, { trim: true }), time: fmt.duration(run.movingSeconds) }));
  }
  function runById(d, id) { return id ? d.runs.find(r => r.id === id) || null : null; }
  function whatOfIds(d, ids) { return runWhatText((Array.isArray(ids) ? ids : []).map(id => runById(d, id)).find(Boolean)); }
  /** The accepted fitness entry and its source run text, e.g. "Test 5 km za 25:00, 29. 11." */
  function acceptedInfo(ctx) {
    const list = ctx.state.training && Array.isArray(ctx.state.training.fitness) ? ctx.state.training.fitness : [];
    const last = list.length ? list[list.length - 1] : null;
    if (!last) return null;
    return { score: last.score, source: last.source, at: last.at, what: whatOfIds(ctx.derived, last.runIds) || fmt.date(last.at, 'dayMonth') };
  }
  /** HR max info from the assessment: { bpm, source, runId, plusMinus } | null (contract §3.5). */
  function hrMaxInfo(fit) {
    const hr = fit && fit.hr;
    if (!hr) return null;
    const m = hr.max && typeof hr.max === 'object' ? hr.max : hr.hrMax && typeof hr.hrMax === 'object' ? hr.hrMax : hr;
    const bpm = m.bpm || m.maxHr || (fit.zones && fit.zones.hr ? fit.zones.hr.maxHr : null);
    return bpm ? { bpm, source: m.source || null, runId: m.runId || null, plusMinus: m.plusMinus || null } : null;
  }
  function hrSourceText(d, info) {
    if (!info) return '';
    if (info.source === 'tanaka') return t('plan.paces.hrTanaka', { pm: info.plusMinus || 11 });
    const what = runWhatText(runById(d, info.runId));
    return what ? t('plan.paces.hrObserved', { what }) : '';
  }
  function goalLabel(goal) {
    if (!goal || goal.type === 'fitness') return '';
    const key = goal.meters === 5000 ? '5k' : goal.meters === 10000 ? '10k' : goal.meters === 21097.5 ? 'half' : goal.meters === 42195 ? 'marathon' : null;
    return key ? t('plan.goalName.' + key) : fmt.kmUnit(goal.meters / 1000);
  }
  function durRange(a, b) { return fmt.duration(a) + '–' + fmt.duration(b); }

  /** Prediction band: charts.predictionBand (WP-D3), else an HTML band with the same numbers. */
  function bandNode(pred, goalSeconds, o) {
    o = o || {};
    if (typeof charts.predictionBand === 'function') {
      const host = h('div.plan-band-host');
      bands.push([host, opts => charts.predictionBand(pred, Object.assign({ goalSeconds: goalSeconds || null, projection: !o.noProjection }, opts))]);
      return host;
    }
    const lo = Math.min(pred.p80[0], goalSeconds || Infinity), hi = Math.max(pred.p80[1], goalSeconds || 0);
    const span = Math.max(1, hi - lo);
    const pos = v => ((v - lo) / span * 100).toFixed(2) + '%';
    const wid = (a, b) => ((b - a) / span * 100).toFixed(2) + '%';
    return h('div.plan-band', { 'aria-hidden': 'true' },
      h('i.plan-band-80.grow-x', { style: { left: pos(pred.p80[0]), width: wid(pred.p80[0], pred.p80[1]) } }),
      h('i.plan-band-50.grow-x', { style: { left: pos(pred.p50[0]), width: wid(pred.p50[0], pred.p50[1]) } }),
      h('i.plan-band-pt.pop', { style: { left: pos(pred.seconds) } }),
      goalSeconds ? h('i.plan-band-goal', { style: { left: pos(goalSeconds) } }) : null);
  }

  /** Phase lane: charts.phaseLane (WP-D3), else segments per phase with the current-week marker. */
  function laneNode(weeks, current, rolling) {
    if (typeof charts.phaseLane === 'function') {
      try { return h('div.plan-lane-host', charts.phaseLane(weeks, current, { caption: !rolling, rolling })); } catch (err) { console.error('phaseLane', err); }
    }
    const groups = [];
    weeks.forEach((w, i) => { const last = groups[groups.length - 1]; if (last && last.phase === w.phase) last.n += 1; else groups.push({ phase: w.phase, n: 1, from: i }); });
    return h('ol.plan-lane', { 'aria-label': t('plan.header.lane', { n: current + 1, phase: phaseName(weeks[Math.max(0, Math.min(weeks.length - 1, current))].phase) }) },
      groups.map(g => {
        const f = current >= g.from + g.n ? 1 : current < g.from ? 0 : (current - g.from + 0.5) / g.n;
        return h('li.plan-lane-seg', { class: ['plan-ph-' + g.phase, current >= g.from && current < g.from + g.n ? 'is-current' : null], style: { flexGrow: String(g.n) } },
          h('span.plan-lane-bar', { 'aria-hidden': 'true' }, h('span.plan-lane-fill', { dataset: { fill: String(f) } })),
          h('span.plan-lane-l', phaseName(g.phase)));
      }));
  }

  function predictionBlock(ctx, pred, opts) {
    const o = opts || {};
    const goalSeconds = o.goalSeconds || null;
    const rows = [
      h('div.plan-pred-main',
        h('span.plan-pred-k', t('plan.prediction.today')),
        h('span.plan-pred-v.num', { dataset: { countTo: String(pred.seconds) } }, fmt.duration(pred.seconds)),
        o.label ? h('span.plan-pred-d', o.label) : null),
      h('p.plan-pred-r',
        h('span', t('plan.prediction.likely') + ' '), h('b.num', durRange(pred.p50[0], pred.p50[1])),
        h('span.plan-sum-sep', { 'aria-hidden': 'true' }, '·'),
        h('span', t('plan.prediction.possible') + ' '), h('b.num', durRange(pred.p80[0], pred.p80[1]))),
      bandNode(pred, goalSeconds, o)
    ];
    // charts.predictionBand draws the projection row itself; the text line only adds "neověřeno"
    if (pred.projection && pred.projection.seconds > 0 && !o.noProjection && typeof charts.predictionBand === 'function') {
      rows.push(h('p.plan-pred-proj', h('span.chip.chip-sm.plan-proj-chip', t('plan.prediction.projection') + ': ' + t('plan.prediction.projectionNote'))));
    } else if (pred.projection && pred.projection.seconds > 0 && !o.noProjection) {
      const pr = pred.projection;
      rows.push(h('p.plan-pred-proj',
        h('span', t('plan.prediction.projection') + ' '), h('b.num', fmt.duration(pr.seconds)),
        pr.p50 ? [h('span', ' · ' + t('plan.prediction.likely') + ' '), h('span.num', durRange(pr.p50[0], pr.p50[1]))] : null,
        h('span.chip.chip-sm.plan-proj-chip', t('plan.prediction.projectionNote'))));
    }
    return h('div.plan-pred', rows);
  }

  function flagsNote(flags) {
    const list = (flags || []).filter(f => has('plan.flag.' + f));
    if (!list.length) return null;
    return h('p.plan-flags', icons.get('info', { size: 14 }), h('span', t('plan.prediction.lowConfidence', { flags: list.map(f => t('plan.flag.' + f)).join(', ') })));
  }

  function setTarget(seconds) {
    const time = fmt.duration(seconds);
    app.update(s => Store.setProfile(s, { targetSeconds: Math.round(seconds) }), { reason: 'plan-target', toast: t('plan.toast.targetSaved', { time }), undo: true });
  }

  function planHeader(ctx, stored, mat) {
    const d = ctx.derived;
    const info = model.planHeaderInfo(stored, mat, ctx.today);
    const fit = d.fitness || null;
    const goal = stored.goal || {};
    const weeks = mat.weeks && mat.weeks.length ? mat.weeks : stored.weeks;
    const stale = staleGoal(ctx, stored);
    const titleBits = [];
    if (info.type === 'fitness') titleBits.push(t('plan.header.fitness', { block: info.block, week: info.weekInBlock }));
    else {
      titleBits.push(goalLabel(goal));
      if (isKey(goal.raceDate)) titleBits.push(fmt.date(goal.raceDate, 'dayMonthYear'));
      if (info.over) titleBits.push(t('plan.header.over'));
      else if (info.weeksLeft != null) titleBits.push(info.weeksLeft > 0 ? t('plan.header.weeksLeft', { n: info.weeksLeft }) : t('plan.header.raceWeek'));
    }
    const cur = Math.max(0, Math.min(weeks.length - 1, info.current));
    const week = weeks[cur];
    const rolling = info.type === 'fitness';
    // charts.phaseLane captions the current week itself; a rolling plan has no total, so its week is a chip
    const chips = rolling && week ? [h('span.chip.chip-sm.chip-cool', t('plan.header.rolling', { n: cur + 1, phase: phaseName(week.phase) }))] : [];
    // the plan's own goal, also after the profile goal changed
    const pred = info.type === 'fitness' || !fit ? null
      : stale ? (fit.predictions && fit.predictions[goal.meters]) || null : d.prediction || fit.goal || null;
    const realism = !stale && fit && fit.realism ? fit.realism : null;
    const target = (!stale && d.profile && d.profile.targetSeconds) || goal.targetSeconds || null;
    if (realism && target && info.type !== 'fitness' && !info.over) chips.push(h('span', { class: 'chip chip-sm ' + (REALISM_CHIP[realism] || ''), dataset: { key: 'plan-realism' } }, t('plan.realism.chip', { time: fmt.duration(target), verdict: t('plan.realism.' + realism) })));

    const body = [];
    const none = () => {
      const test = mat.test || null;
      const key = d.predictionHidden ? (d.safety && d.safety.doctor ? 'doctor' : 'stop') : test && test.state === 'needsConfirm' && test.confirm !== 'missed' ? 'confirm' : test && (test.state === 'pending' || test.state === 'needsConfirm') && test.kind === 'timeTrial' ? 'none' : 'beginner';
      return h('p.plan-pred-none', t('plan.prediction.' + key));
    };
    if (info.over) { /* the finish card below has the result; a forecast of a past race says nothing */ }
    else if (fit && fit.status === 'beginner') body.push(h('p.plan-pred-none', t('plan.prediction.beginner')));
    else if (info.type === 'fitness') {
      const ps = fit && fit.predictions ? [5000, 10000].map(m => fit.predictions[m]).filter(p => p && p.seconds > 0) : [];
      if (ps.length) body.push(h('div.plan-pred-fit', h('p.plan-pred-t', t('plan.prediction.fitness')), ps.map(p => predictionBlock(ctx, p, { label: fmt.kmUnit(p.meters / 1000, { trim: true }), noProjection: true }))));
      else body.push(none());
    } else if (pred && pred.seconds > 0 && pred.p50 && pred.p80) {
      body.push(predictionBlock(ctx, pred, { goalSeconds: target, noProjection: stale }));
    } else body.push(none());

    // explanation of the prediction: anchor + weekly km + why the range is lopsided
    const acc = acceptedInfo(ctx);
    if (fit && fit.status !== 'beginner' && acc && fit.weeklyKm && fit.weeklyKm.km != null && body.length && !body[0].classList.contains('plan-pred-none')) {
      body.push(h('p.plan-src', t('plan.prediction.source', { anchor: acc.what, km: fmt.number(Math.round(fit.weeklyKm.km)) })));
    }
    if (!info.over) body.push(flagsNote(pred && pred.flags ? pred.flags : !pred && info.type === 'race' ? [] : fit && fit.flags));
    if (!info.over && (mat.events || []).indexOf('raceAtRisk') >= 0 && has('planner.reason.raceNotReady')) body.push(h('p.plan-flags', icons.get('warning', { size: 14 }), h('span', t('planner.reason.raceNotReady'))));
    if (realism === 'unrealistic' && !info.over && pred && pred.p50 && info.type !== 'fitness') {
      body.push(h('div.plan-suggest', h('span.plan-suggest-t', t('plan.realism.suggest')),
        h('button.btn.btn-sm.btn-outline', { type: 'button', dataset: { key: 'plan-goal-point' }, title: t('plan.realism.pointHint'), onClick: () => setTarget(pred.seconds) }, t('plan.realism.point', { time: fmt.duration(pred.seconds) })),
        h('button.btn.btn-sm.btn-outline', { type: 'button', dataset: { key: 'plan-goal-edge' }, title: t('plan.realism.edgeHint'), onClick: () => setTarget(pred.p50[0]) }, t('plan.realism.edge', { time: fmt.duration(pred.p50[0]) })),
        h('button.btn.btn-sm.btn-ghost', { type: 'button', dataset: { key: 'plan-goal-longer' }, onClick: () => app.dialogs.open('planSetup', { reason: 'regenerate' }) }, t('plan.realism.longer'))));
    }
    return h('section.card.card-pad-lg.card-signal.plan-head', { 'aria-labelledby': 'plan-head-title' },
      h('div.plan-head-top',
        h('div.plan-head-titles',
          h('span.eyebrow', t('plan.header.eyebrow')),
          h('h2.plan-head-title#plan-head-title', { tabindex: '-1', dataset: { key: 'plan-head-title' } }, fmt.typo(titleBits.join(' · '))),
          chips.length ? h('div.plan-head-chips', chips) : null),
        h('button.btn.btn-sm.btn-ghost.plan-head-new', { type: 'button', 'aria-label': t('plan.header.newPlanLabel'), dataset: { key: 'plan-new' }, onClick: () => app.dialogs.open('planSetup', { reason: 'regenerate' }) },
          icons.get('refresh', { size: 16 }), t('plan.header.newPlan'))),
      laneNode(weeks, info.over ? weeks.length : weeks[0] && ctx.today < weeks[0].start ? -1 : cur, rolling),
      stale ? h('p.plan-stale', { role: 'status' }, icons.get('info', { size: 14 }), h('span', t('plan.header.previousGoal'))) : null,
      body.filter(Boolean).length ? h('div.plan-head-body', body) : null);
  }

  /** After the race (or on race day once it is logged): the result, what the next days look like, the next plan. */
  function finishCard(ctx, stored, mat) {
    const f = mat.finish;
    if (!f || (!f.over && !f.result)) return null;
    const ask = !!f.askResult && !f.result;
    const km = f.meters / 1000;
    const resting = isKey(f.nextPlanFrom) && ctx.today < f.nextPlanFrom;
    const log = () => openLog(model.logDate(f.raceDate, ctx.today), { type: 'race', distance: Math.round(km * 10) / 10, planSessionId: 'plan-' + f.raceDate });
    return h('article.card.card-pad-lg.card-raised.card-signal.plan-finish', { 'aria-labelledby': 'plan-finish-title' },
      h('span.eyebrow', t('plan.finish.eyebrow')),
      h('h2.plan-next-title#plan-finish-title', ask ? t('plan.finish.ask') : f.result ? fmt.typo(t('plan.finish.done', { distance: fmt.kmUnit(km, { trim: true }), time: fmt.duration(f.result.seconds) })) : goalLabel(stored.goal)),
      ask ? h('p.plan-next-desc', t('plan.finish.askText')) : null,
      h('p.plan-next-desc', resting ? fmt.typo(t('plan.finish.rest', { date: fmt.date(f.nextPlanFrom, 'dayMonth') })) : t('plan.finish.next')),
      h('div.btn-row.plan-next-actions',
        ask ? h('button.btn.btn-primary', { type: 'button', dataset: { key: 'plan-finish-log' }, onClick: log }, icons.get('flag'), t('plan.finish.log')) : null,
        h('button', { type: 'button', class: ['btn', ask || resting ? 'btn-secondary' : 'btn-primary'], dataset: { key: 'plan-finished-new' }, onClick: () => app.dialogs.open('planSetup', { reason: 'regenerate' }) }, icons.get('plus'), t('plan.header.newPlan'))));
  }

  /** The profile goal no longer matches the plan's goal ("Plán je pro předchozí cíl"). */
  function staleGoal(ctx, stored) {
    const p = ctx.derived.profile || {}, g = stored.goal || {};
    if ((p.goalType === 'fitness') !== (g.type === 'fitness')) return true;
    if (g.type === 'fitness') return false;
    const P = Planner();
    if (P && typeof P.goalOf === 'function') { try { const now = P.goalOf(p); return !!now && now.meters !== g.meters; } catch (e) { return false; } }
    return false;
  }

  // ---- proposals

  function proposalText(ctx, p) {
    const d = ctx.derived;
    const run = runById(d, (p.evidenceRunIds || [])[0]);
    const q = p.params || {};
    const params = Object.assign({}, dispParams(q), {
      what: p.reason === 'testLogged' ? fmt.kmUnit((q.meters || 5000) / 1000, { trim: true }) : runPlainText(run) || '',
      time: q.seconds > 0 ? fmt.duration(q.seconds) : '', from: fmtScore(p.fromScore), to: fmtScore(p.toScore)
    });
    if (!isScored(p)) { delete params.from; delete params.to; Object.assign(params, { from: kmOf(q.from), to: kmOf(q.to) }); }
    // an initial proposal from a race is not a "test": the general text names the run
    const keys = p.kind === 'initial' && p.reason !== 'testLogged' ? [] : [p.reason, p.kind].filter(Boolean).map(k => 'planner.proposal.' + k);
    if (p.kind === 'initial') keys.push('plan.proposal.fallback.initial');
    for (const key of keys) if (has(key)) return fmt.typo(t(key, params));
    return fmt.typo(t('plan.proposal.fallback.' + (has('plan.proposal.fallback.' + p.kind) ? p.kind : 'anchorUp'), params));
  }
  const isScored = p => typeof p.toScore === 'number' && Number.isFinite(p.toScore);
  const kmOf = v => (typeof v === 'number' ? fmt.number(v, { maxDecimals: 1 }) : '');

  /** Accepts a proposal (app.plan.acceptProposal: paces, or the stored plan changed in place); extra: date / option. */
  function acceptProposal(p, extra) {
    const scored = isScored(p);
    pendingFocus = scored ? 'plan-paces-title' : 'plan-head-title';
    flashPaces = scored;
    const r = app.plan.acceptProposal(p, extra);
    if (!r.ok) app.toast(t('plan.proposal.failed'), { kind: 'error' });
  }
  function declineProposal(p) {
    pendingFocus = 'plan-head-title';
    app.plan.declineProposal(p);
  }

  /** What accepting a plan proposal needs: the test day, how to add, or nothing (realign). */
  function planChoice(p, text) {
    const a = p.action || {};
    const main = (key, label, run, primary) => h('button', { type: 'button', class: ['btn', 'btn-sm', primary ? 'btn-primary' : 'btn-secondary'], 'aria-label': label + '. ' + text, dataset: { key: 'plan-prop-accept:' + p.key + (key ? ':' + key : '') }, onClick: run }, h('span', label));
    if (a.type === 'scheduleTest') {
      const options = (a.options || []).slice(0, 6);
      if (!options.some(x => x.date === a.date)) options.unshift({ date: a.date, reasons: [] });
      let selected = a.date;
      const label = t('plan.proposal.day');
      const group = h('div.plan-move.plan-prop-days', { role: 'radiogroup', 'aria-label': label });
      const paint = () => Array.from(group.children).forEach((b, i) => { const on = options[i].date === selected; b.setAttribute('aria-checked', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; });
      options.forEach((o, i) => group.append(h('button.plan-move-day', {
        type: 'button', role: 'radio', dataset: { key: 'plan-prop-day:' + o.date },
        onClick: () => { selected = o.date; paint(); },
        onKeydown: e => {
          const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
          if (!step) return;
          e.preventDefault();
          const j = Math.max(0, Math.min(options.length - 1, i + step));
          selected = options[j].date; paint(); group.children[j].focus();
        }
      }, h('span', fmt.date(o.date, 'long')), o.reasons.indexOf('keySpacing') >= 0 ? h('span.plan-move-why', t('plan.proposal.keySpacing')) : null)));
      paint();
      return { body: h('div.plan-prop-choice', h('p.plan-main-t', label), group), buttons: [main('', t('plan.proposal.schedule'), () => acceptProposal(p, { date: selected }), true)] };
    }
    if (a.type === 'chooseDose') {
      return { body: null, buttons: (a.options || []).map((o, i) => main(o.id, o.id === 'addRun' ? t('plan.proposal.addRunDay', { day: I18n.t('common.weekdayLong.' + o.day) }) : t('planner.proposal.' + o.id), () => acceptProposal(p, { option: o.id }), i === 0)) };
    }
    const q = p.params || {};
    return { body: q.weeks > 0 && has('planner.proposal.realignResult') ? h('p.plan-src', fmt.typo(t('planner.proposal.realignResult', { from: kmOf(q.from), to: kmOf(q.to) }))) : null, buttons: [main('', t('plan.proposal.realign'), () => acceptProposal(p), true)] };
  }

  function proposalsCard(ctx) {
    const list = Array.isArray(ctx.derived.proposals) ? ctx.derived.proposals : [];
    if (!list.length) return null;
    const rows = list.map(p => {
      const text = proposalText(ctx, p);
      const scored = isScored(p);
      const table = scored ? model.proposalRows(p) : [];
      const choice = scored ? null : planChoice(p, text);
      const fmtRow = r => (r ? (r.slow ? paceRange(r.fast, r.slow) : fmt.pace(r.fast)) + NB + '/km' : Format.EMPTY);
      return h('li.plan-prop', { dataset: { key: 'plan-prop:' + p.key } },
        h('p.plan-prop-text', text),
        table.length ? h('table.table.plan-prop-table', { 'aria-label': t('plan.proposal.table') },
          h('thead', h('tr', h('th', h('span.sr-only', t('plan.paces.title'))), h('th.r', t('plan.proposal.now')), h('th.r', t('plan.proposal.next')))),
          h('tbody', table.map(r => h('tr', h('th', { scope: 'row' }, t('plan.paces.' + r.key)), h('td.r.num', fmtRow(r.from)), h('td.r.num.plan-prop-new', fmtRow(r.to)))))) : null,
        choice ? choice.body : null,
        h('div.btn-row.plan-prop-actions',
          scored ? h('button.btn.btn-primary.btn-sm', {
            type: 'button', dataset: { key: 'plan-prop-accept:' + p.key }, 'aria-label': t('plan.proposal.acceptLabel', { what: text }), onClick: () => acceptProposal(p)
          }, icons.get('check', { size: 16 }), t(p.kind === 'initial' ? 'plan.proposal.acceptInitial' : 'plan.proposal.accept')) : choice.buttons,
          p.kind === 'initial' ? null : h('button.btn.btn-ghost.btn-sm', {
            type: 'button', dataset: { key: 'plan-prop-decline:' + p.key },
            'aria-label': scored ? t('plan.proposal.declineLabel', { what: text }) : t('plan.proposal.laterLabel', { what: text }),
            onClick: () => declineProposal(p)
          }, scored ? t('plan.proposal.decline') : t('plan.proposal.later'))));
    });
    const anyScored = list.some(isScored), anyPlan = list.some(p => !isScored(p));
    return h('section.card.card-pad.plan-props', { 'aria-labelledby': 'plan-props-title' },
      h('div.card-head', h('h2.card-title#plan-props-title', icons.get(anyScored ? 'gauge' : 'calendar-check', { size: 18 }), t('plan.proposal.' + (anyScored && anyPlan ? 'titleBoth' : anyPlan ? 'titlePlan' : 'title'))), list.length > 1 ? h('span.badge-count', String(list.length)) : null),
      h('ul.plan-prop-list', { 'aria-live': 'polite' }, rows));
  }

  // ---- next session (plan)

  function override(kind, date, name, extra) {
    const today = app.today();
    const o = Object.assign({ date, kind }, extra || {});
    let toast = kind === 'skip' ? t('plan.toast.skipped', { name }) : t('plan.toast.easier', { name });
    if (kind === 'move') toast = moveToast(o, name, today);
    pendingFocus = 'plan-day:' + date;
    app.update(s => Store.addOverride(s, o, { today }), { reason: 'plan-override', toast, undo: true });
  }
  /** What the move really does (the plan may turn a hard session into an easy run, or refuse the day). */
  function moveToast(o, name, today) {
    const params = { date: fmt.date(o.to, 'dayMonth'), name };
    const before = planDay(app.derived().plan, o.date);
    const r = Store.addOverride(app.state(), o, { today });
    const after = r.ok ? planDay(app.deriveFrom(r.state, today).plan, o.to) : null;
    if (!before || !before.session || !after || !after.session) return t('plan.toast.moveRefused', params);
    if (after.session.type === before.session.type) return t('plan.toast.moved', params);
    return t(before.session.key && !after.session.key ? 'plan.toast.movedEasy' : 'plan.toast.moved', params);
  }
  function planDay(mat, date) {
    for (const w of (mat ? [mat.pre].concat(mat.weeks || []) : [])) for (const x of (w && w.days) || []) if (x.date === date) return x;
    return null;
  }

  /** The readiness check-in (recovery.js, variant 'readiness'): it shows the live verdict and its choices itself. */
  function readinessBlock(ctx, session) {
    let checkin = null;
    if (ctx.components.has('recoveryCheckin')) {
      try { checkin = ctx.components.create('recoveryCheckin', { date: ctx.today, variant: 'readiness', key: 'plan-ready-in', headingLevel: 3 }); } catch (err) { console.error('recoveryCheckin', err); }
    }
    if (!checkin) return null;
    return h('div.plan-ready-wrap', { 'aria-label': t('plan.readiness.title'), role: 'group' }, checkin,
      session.softened ? h('p.plan-ready-why', { role: 'status', 'aria-live': 'polite' }, t('plan.readiness.softened')) : null);
  }

  function mainSetNode(workout, ctx, group) {
    const m = model.mainSet(workout);
    if (!m) return null;
    const wrapped = { steps: [m] };
    return h('div.plan-main-set', h('p.plan-main-t', t('plan.plan.mainSet')), stepList(wrapped, ctx, group, t('plan.plan.mainSet')));
  }

  function sourceLine(ctx, session) {
    const d = ctx.derived, acc = acceptedInfo(ctx);
    const bits = [];
    const paced = session.workout && session.workout.steps && JSON.stringify(session.workout.steps).indexOf('"pace"') >= 0;
    if (acc && paced) bits.push(t('plan.plan.sourcePaces', { score: fmtScore(acc.score), what: acc.what }));
    const zhr = d.fitness && d.fitness.zones && d.fitness.zones.hr;
    const info = hrMaxInfo(d.fitness);
    const hrStep = session.workout && JSON.stringify(session.workout.steps || []).indexOf('"hr"') >= 0;
    if (hrStep && zhr && info) bits.push(t('plan.plan.sourceHr', { cap: Math.round(session.type === 'recovery' ? zhr.recoveryMax : zhr.easyMax), max: Math.round(info.bpm), source: hrSourceText(d, info) }));
    const reasons = (session.reasons || []).map(reasonText).filter(Boolean);
    return bits.length || reasons.length ? h('div.plan-next-basis', bits.length ? h('p', upFirst(fmt.typo(bits.join(' · ')))) : null, reasons.map(r => h('p', r))) : null;
  }

  /** Why a day of the plan is empty (illRest, painStop, weekDone, afterRaceRest, ...), or null. */
  function noteText(note) {
    if (!note || !note.code) return null;
    for (const key of ['planner.note.' + note.code, 'plan.note.' + note.code]) if (has(key)) return fmt.typo(t(key, dispParams(note.params)));
    return null;
  }
  function todayNote(mat, today) { const x = planDay(mat, today); return x ? noteText(x.note) : null; }

  function planNextCard(ctx, stored, mat) {
    const d = ctx.derived;
    const ns = d.nextSession;
    // a library session booked first still wins (contract: booked > plan > engine)
    if (ns && ns.source === 'planned') return nextCard(ctx);
    const head = extra => h('div.plan-next-head', h('span.eyebrow', t(mat.status === 'awaitingTest' ? 'plan.test.eyebrow' : 'plan.next.eyebrow')), extra);
    if (mat.status === 'finished' && !(ns && ns.source === 'plan')) return nextCard(ctx);
    let session = mat.today || mat.next || null;
    const health = mat.health ? mat.health.state : null;
    // an ill day (or a stop): the check-in stays here, so "I am well again" is one tap away
    const painRest = health === 'pain' && mat.health.code === 'painSevere';
    if (!mat.today && (health === 'ill' || health === 'stop' || painRest)) {
      const note = todayNote(mat, ctx.today);
      return h('article.card.card-pad-lg.card-raised.plan-next.plan-next-rest', head(h('span.chip.chip-accent', t('plan.next.today'))),
        h('h2.plan-next-title', t(health === 'stop' ? 'plan.health.stopTitle' : painRest ? 'plan.health.painTitle' : 'plan.health.illTitle')),
        note ? h('p.plan-next-desc', note) : null,
        health === 'ill' ? readinessBlock(ctx, {}) : null,
        (health === 'ill' || painRest) && mat.next ? h('p.plan-src', t('plan.health.nextOn', { date: fmt.date(mat.next.date, 'long'), name: sessionTitle(mat.next) })) : null);
    }
    if (ns && ns.source === 'plan' && ns.session) session = ns.session;
    const testId = stored.test ? stored.test.sessionId : null;
    // the runner's test showed beginner level: recommend an effort-based plan (contract §4)
    if (mat.status === 'awaitingTest' && stored.inputs && stored.inputs.level === 'runner' && d.fitness && d.fitness.status === 'beginner' && mat.test && mat.test.runId) {
      return h('article.card.card-pad-lg.card-raised.card-signal.plan-next',
        head(null), h('h2.plan-next-title', t('plan.test.beginner')), h('p.plan-next-desc', t('plan.test.beginnerText')),
        h('div.btn-row.plan-next-actions', h('button.btn.btn-primary', { type: 'button', dataset: { key: 'plan-beginner-switch' }, onClick: () => app.dialogs.open('planSetup', { reason: 'beginnerSwitch' }) }, t('plan.test.open'))));
    }
    if (!session) {
      return h('article.card.card-pad-lg.card-raised.plan-next.plan-next-rest', head(null),
        h('h2.plan-next-title', t('plan.plan.restTitle')),
        todayNote(mat, ctx.today) ? h('p.plan-next-desc', todayNote(mat, ctx.today)) : null,
        mat.status === 'awaitingTest' ? h('p.plan-next-desc', t(waitingKey(mat))) : null);
    }
    const w = session.workout;
    const group = sessionGroup(session);
    const stats = model.sessionStats(session);
    const isToday = session.date === ctx.today;
    // after a "yes" in the health questions no race time, pace or race-day strategy is suggested
    const race = session.race ? (d.predictionHidden ? { meters: session.race.meters, text: t('plan.prediction.' + (d.safety && d.safety.doctor ? 'doctor' : 'stop')) } : session.race) : null;
    // the test day of the plan stops being the test once the test was done on another day (0.9.1: an early easy run counted as the talk test)
    const testDone = !!(mat.test && mat.test.state === 'done');
    const isTest = (session.id === testId && !testDone) || session.type === 'timeTrial' || session.type === 'talkTest';
    const pw = (mat.weeks || []).find(x => x.days && x.days.some(day => day.date === session.date));
    const chips = [
      isToday ? h('span.chip.chip-accent', t('plan.next.today')) : h('span.chip', fmt.relDay(session.date, ctx.today)),
      session.key ? h('span.chip.chip-plan', t('plan.plan.keyDay')) : null
    ];
    const easy = d.fitness && d.fitness.zones ? d.fitness.zones.easy : null;
    const gentle = ['easy', 'recovery', 'long', 'mediumLong'].indexOf(session.type) >= 0;
    const time = race ? (race.targetSeconds ? { seconds: race.targetSeconds, approx: true } : null) : stats && stats.time;
    const targetCell = race && race.targetPace ? statCell(t('plan.next.racePace'), approx(dom.val(fmt.pace(race.targetPace), '/km'), true))
      : stats && stats.target ? statCell(t('plan.next.target'), rangeVal(stats.target))
        : stats && stats.hr ? statCell(t('plan.next.hrCap'), h('span.plan-stat-text', t('plan.next.hrCapValue', { n: stats.hr })))
          // no heart rate known: the easy pace guides the easy runs
          : gentle && easy && easy.slow > easy.fast ? statCell(t('plan.next.target'), rangeVal(easy))
            : statCell(t('plan.next.target'), h('span.plan-stat-text', session.type === 'timeTrial' ? t('plan.next.allOut') : t('plan.next.byFeel')));
    const statsRow = stats ? h('div.plan-next-stats',
      stats.distance && !timedSession(session) ? statCell(t('plan.next.distance'), approx(kmVal(stats.distance.meters), stats.distance.approx)) : null,
      time ? statCell(t(race ? 'plan.next.raceTime' : 'plan.next.duration'), approx(durationVal(time.seconds), time.approx)) : null,
      targetCell) : null;
    let advice = null;
    if (d.recoveryAdvice) {
      const a = d.recoveryAdvice;
      advice = ctx.components.create('callout', {
        kind: 'warn', icon: 'warning', title: t('plan.next.adviceTitle'),
        text: isToday
          ? t('plan.next.adviceToday', { fatigue: a.fatigue != null ? a.fatigue : '–', soreness: a.soreness != null ? a.soreness : '–' })
          : t('plan.next.adviceLater', { fatigue: a.fatigue != null ? a.fatigue : '–', soreness: a.soreness != null ? a.soreness : '–', date: fmt.date(session.date, 'dayMonth') })
      });
      advice.classList.add('plan-advice');
      advice.setAttribute('role', 'status');
    }
    const testText = isTest ? h('p.plan-next-desc.plan-test-how', t(session.type === 'talkTest' ? 'plan.test.talkTestHow' : 'plan.test.timeTrialHow')) : null;
    const raceNotes = race ? raceNode(race) : null;
    const problem = isTest && mat.test && mat.test.problem && has('plan.test.problem.' + mat.test.problem) ? h('p.plan-test-late', icons.get('info', { size: 14 }), h('span', t('plan.test.problem.' + mat.test.problem))) : null;
    const overdue = isTest && session.date < ctx.today ? h('p.plan-test-late', icons.get('info', { size: 14 }), h('span', t('plan.test.overdue', { date: fmt.date(session.date, 'dayMonth') }))) : null;
    const prefillData = model.sessionPrefill(session);
    const actions = h('div.btn-row.plan-next-actions',
      w ? h('button.btn.btn-primary', { type: 'button', dataset: { key: 'plan-next-watch' }, onClick: () => openExport({ workout: w, date: session.date }) }, icons.get('watch'), t('plan.next.toWatch')) : null,
      h('button.btn.btn-secondary', { type: 'button', dataset: { key: 'plan-next-log' }, onClick: () => openLog(model.logDate(session.date, ctx.today), prefillData) }, icons.get('edit'), t('plan.next.logResult')));
    // softened sessions (ill -> easy run) keep the check-in, so the answers stay editable and the choices visible
    const ready = (session.key || session.softened || isTest || race) && isToday ? readinessBlock(ctx, session) : null;
    return h('article.card.card-pad-lg.card-raised.card-signal.plan-next', { class: advice ? 'has-advice' : null, 'aria-labelledby': 'plan-next-title', dataset: { session: session.id } },
      head(h('span.plan-next-chips', chips)),
      h('div.plan-next-grid',
        h('div.plan-next-info',
          h('p.plan-next-date', fmt.date(session.date, 'long')),
          h('h2.plan-next-title#plan-next-title', sessionTitle(session)),
          pw && pw.index >= 0 ? h('p.plan-next-week', t('plan.plan.week', { n: pw.index + 1, phase: phaseName(pw.phase) })) : null,
          testText || (race && race.text ? h('p.plan-next-desc.plan-race-text', fmt.typo(race.text)) : sessionPurpose(session) ? h('p.plan-next-desc', sessionPurpose(session)) : null),
          overdue,
          problem,
          mat.status === 'awaitingTest' && isTest ? h('p.plan-next-basis', t(waitingKey(mat))) : null,
          statsRow,
          ready,
          advice,
          actions,
          sourceLine(ctx, session)),
        raceNotes ? h('div.plan-next-plan', raceNotes) : w ? h('div.plan-next-plan',
          mainSetNode(w, ctx, group),
          w.steps.length > 1 || w.steps.some(x => x.kind === 'repeat') ? profile(w, d, group) : null,
          h('p.plan-main-t', t('plan.plan.all')),
          stepList(w, ctx, group, t('plan.next.steps')),
          stats && stats.target && stats.target.fast ? paceContextNode(stats.target, d, group) : null) : null));
  }
  /** Why the plan still waits for its first test. */
  function waitingKey(mat) {
    const test = mat.test || {};
    return 'plan.test.' + (test.state === 'needsConfirm' ? (test.confirm === 'run' ? 'confirmRun' : test.confirm === 'missed' ? 'confirmMissed' : 'confirm') : test.kind === 'talkTest' ? 'waitingTalk' : 'waiting');
  }
  /** Race-day strategy (Session.race.strategy, texts localized by the planner). */
  function raceNode(race) {
    const rd = race.strategy || {};
    const texts = ['pacing', 'hrCap', 'warmup', 'fuel', 'hydration', 'caffeine'].map(k => rd[k] && rd[k].text).concat((rd.notes || []).map(n => n && n.text))
      .filter(x => typeof x === 'string' && x.trim());
    return texts.length ? h('div.plan-raceday', h('p.plan-main-t', t('plan.overview.raceDay')), h('ul', texts.map(x => h('li', fmt.typo(x))))) : null;
  }

  // ---- paces

  function pacesCard(ctx, stored) {
    const d = ctx.derived;
    const fit = d.fitness || null;
    const zones = fit && fit.zones;
    // after a "yes" in the health questions only the paces the plan still uses are listed
    const hidden = d.safety && d.safety.doctor ? (d.safety.intensity === 'easy' ? ['threshold', 'interval', 'rep', 'tenK'] : ['interval', 'rep']) : [];
    const rows = model.paceRows(zones).filter(r => hidden.indexOf(r.key) < 0);
    const acc = acceptedInfo(ctx);
    const body = [];
    if (!rows.length) {
      const test = (d.plan && d.plan.test) || null;
      const key = test && test.state === 'needsConfirm' && test.confirm !== 'missed' ? 'confirm' : test && (test.state === 'pending' || test.state === 'needsConfirm') && test.kind === 'timeTrial' ? 'none' : 'byFeel';
      body.push(h('p.plan-up-empty', t('plan.paces.' + key)));
      if (key === 'byFeel' && d.plan && d.plan.status === 'active' && stored && stored.inputs && stored.inputs.level === 'runner') body.push(h('p.plan-src', t('plan.test.noTest')));
    }
    else {
      body.push(h('dl.plan-paces', rows.map(r => h('div.plan-pace-row', { dataset: { pace: r.key } },
        h('dt', h('span.plan-pace-k', t('plan.paces.' + r.key)), h('span.plan-pace-why', t('plan.paces.why.' + r.key))),
        h('dd.num', r.slow ? paceRangeUnit(r.fast, r.slow) : fmt.paceUnit(r.fast))))));
      if (acc) body.push(h('p.plan-src', t('plan.paces.source', { score: fmtScore(acc.score), what: acc.what }) + ' ' + t('planner.term.fitnessScore')));
    }
    const hr = zones && zones.hr;
    const info = hrMaxInfo(fit);
    if (hr && info) {
      const hrRows = [['hrMax', info.bpm], ['lthr', hr.lthr], ['easyMax', hr.easyMax], ['recoveryMax', hr.recoveryMax], ['marathonMax', hr.marathonMax]].filter(x => x[1] > 0);
      body.push(h('dl.plan-paces.plan-hr', hrRows.map(([k, v]) => h('div.plan-pace-row', h('dt', h('span.plan-pace-k', t('plan.paces.' + k))), h('dd.num', t('plan.paces.bpm', { n: Math.round(v) }))))));
      const src = hrSourceText(d, info);
      if (src) body.push(h('p.plan-src', upFirst(fmt.typo(src))));
    } else if (rows.length) body.push(h('p.plan-src', t('plan.paces.hrNone')));
    const rev = model.revertTarget(ctx.state.training);
    if (rev) {
      body.push(h('button.btn.btn-sm.btn-ghost.plan-revert', {
        type: 'button', dataset: { key: 'plan-revert' },
        onClick: () => {
          pendingFocus = 'plan-paces-title';
          flashPaces = true;
          app.plan.revertPaces({ reason: 'plan-revert', toast: t('plan.proposal.reverted', { score: fmtScore(rev.to) }) });
        }
      }, icons.get('undo', { size: 16 }), t('plan.proposal.revert')));
    }
    return h('section.card.card-pad.plan-paces-card', { 'aria-labelledby': 'plan-paces-title' },
      h('div.card-head', h('h2.card-title#plan-paces-title', { tabindex: '-1', dataset: { key: 'plan-paces-title' } }, t('plan.paces.title')),
        acc ? h('span.chip.chip-sm', fmtScore(acc.score)) : null),
      body);
  }

  // ---- overview

  function overviewCard(ctx, stored, mat) {
    const weeks = mat.weeks && mat.weeks.length ? mat.weeks : stored.weeks.map((w, i) => Object.assign({ index: i, days: [] }, w));
    const cur = Number.isInteger(mat.currentWeek) ? mat.currentWeek : 0;
    const items = weeks.map((w, i) => {
      const sw = stored.weeks[i] || {};
      const sessions = (w.days || []).filter(x => x.session).map(x => x.session);
      const keys = sessions.filter(x => x.key).map(sessionTitle);
      const range = fmt.weekRange(w.start, Runs.addDays(w.start, 6));
      const km = w.targetKm != null ? w.targetKm : sw.plannedKm;
      // the long run really planned (the caps may shorten the stored one)
      const longKm = sessions.filter(x => /^long/.test(x.type) && x.plannedKm > 0).reduce((m, x) => Math.max(m, x.plannedKm), 0) || w.longKm || sw.plannedLongKm;
      const walkMin = Math.round(sessions.reduce((m, x) => m + (x.plannedMinutes > 0 ? x.plannedMinutes : 0), 0)); // walk-to-run weeks go by time
      const detail = [];
      if (sessions.length) {
        detail.push(h('ul.plan-ov-list', sessions.map(x => h('li', { class: x.key ? 'is-key' : null },
          h('span.plan-ov-d.num', fmt.date(x.date, 'short')),
          h('span.plan-ov-n', h('i', { class: 'dot dot-' + sessionGroup(x), 'aria-hidden': 'true' }), sessionTitle(x)),
          timedSession(x) ? h('span.plan-ov-amt.num', Math.round(x.plannedMinutes) + NB + t('common.unit.min')) : null,
          x.workout ? h('button.icon-btn.icon-btn-sm', { type: 'button', 'aria-label': t('plan.library.toWatchLabel', { name: sessionTitle(x) }), dataset: { key: 'plan-ov-watch:' + x.date }, onClick: () => openExport({ workout: x.workout, date: x.date }) }, icons.get('watch', { size: 15 })) : null))));
      } else detail.push(h('p.plan-up-empty', t('plan.overview.noDetail')));
      (w.reasons || []).map(reasonText).filter(Boolean).forEach(r => detail.push(h('p.plan-src', r)));
      if (w.kind === 'race') {
        const raceDay = sessions.find(x => x.type === 'race' && x.race);
        const rd = raceDay && !ctx.derived.predictionHidden ? raceNode(raceDay.race) : null;
        if (rd) detail.push(h('p.plan-src', fmt.typo(raceDay.race.text)), rd);
        // 5 / 7 / 10 / 21 days by distance, from the planner
        const easyDays = mat.postRace && raceDay ? Runs.daysBetween(raceDay.date, mat.postRace.firstQualityDate) : null;
        if (easyDays > 0 && has('planner.reason.postRace')) detail.push(h('p.plan-src', fmt.typo(t('planner.reason.postRace', { n: easyDays, days: easyDays }))));
      }
      const tags = [];
      if (w.kind && w.kind !== 'build' && has('plan.kind.' + w.kind)) tags.push(h('span.chip.chip-sm', { class: w.kind === 'race' ? 'chip-accent' : null }, t('plan.kind.' + w.kind)));
      if (sw.tuneUp || w.tuneUp) tags.push(h('span.chip.chip-sm.chip-warn', t('plan.kind.tuneUp')));
      if (i === cur) tags.push(h('span.chip.chip-sm.chip-accent', t('plan.overview.current')));
      return h('li', { class: ['plan-ov-week', 'plan-ph-' + w.phase, i === cur ? 'is-current' : null, i < cur ? 'is-past' : null] },
        h('details', { open: i === cur ? true : null },
          h('summary', { dataset: { key: 'plan-ov:' + w.start }, 'aria-label': t('plan.overview.toggle', { n: i + 1, range }) },
            h('span.plan-ov-n1.num', String(i + 1)),
            h('span.plan-ov-main', h('span.plan-ov-ph', phaseName(w.phase)), h('span.plan-ov-range.num', range)),
            h('span.plan-ov-tags', tags),
            h('span.plan-ov-km.num', w.phase === 'walkToRun' ? (walkMin ? walkMin + NB + t('common.unit.min') : '') : km != null ? t('plan.overview.km', { km: fmt.km(km) }) : ''),
            icons.get('chevron-down', { size: 16, className: 'plan-ov-chev' })),
          h('div.plan-ov-body',
            longKm > 0 ? h('p.plan-ov-meta', t('plan.overview.long', { km: fmt.km(longKm) })) : null,
            keys.length ? h('p.plan-ov-meta', t('plan.overview.keys', { names: keys.join(', ') })) : null,
            detail)));
    });
    return h('section.card.card-pad.plan-ov', { 'aria-labelledby': 'plan-ov-title' },
      h('div.card-head', h('h2.card-title#plan-ov-title', t('plan.overview.title')), h('span.badge-count', String(weeks.length))),
      h('ol.plan-ov-weeks', items));
  }

  // ---- move dialog (override 'move')

  function openMove(day, session) {
    const name = sessionTitle(session);
    const P = Planner();
    const mat = app.derived().plan;
    const targets = P && typeof P.moveTargets === 'function' ? P.moveTargets({ materialized: mat, date: day.date }) : { allowed: [], discouraged: [], best: null };
    const options = targets.allowed.concat(targets.discouraged).sort((a, b) => (a.date < b.date ? -1 : 1));
    let selected = targets.best;
    const buttons = options.map(o => h('button.plan-move-day', {
      type: 'button', role: 'radio', class: o.reasons.length ? 'is-warn' : null, dataset: { key: 'plan-move:' + o.date }
    }, h('span', fmt.date(o.date, 'long')),
    o.reasons.length ? h('span.plan-move-why', o.reasons.filter(r => has('plan.move.reason.' + r)).map(r => t('plan.move.reason.' + r)).join('; '))
      : o.date === targets.best ? h('span.plan-move-best', t('plan.move.best')) : null));
    const cancel = h('button.btn.btn-secondary', { type: 'button' }, t('common.button.cancel'));
    const ok = h('button.btn.btn-primary', { type: 'button' }, icons.get('calendar'), t('plan.move.confirm'));
    const paint = () => {
      buttons.forEach((b, i) => {
        const on = options[i].date === selected;
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on || (!selected && i === 0) ? 0 : -1;
      });
      ok.disabled = !selected;
    };
    buttons.forEach((b, i) => b.addEventListener('click', () => { selected = options[i].date; paint(); }));
    const group = h('div.plan-move', { role: 'radiogroup', 'aria-label': t('plan.move.grid') }, buttons);
    group.addEventListener('keydown', e => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!step || !options.length) return;
      e.preventDefault();
      const at = options.findIndex(o => o.date === selected);
      const i = Math.max(0, Math.min(options.length - 1, at < 0 ? 0 : at + step));
      selected = options[i].date; paint(); buttons[i].focus();
    });
    paint();
    let after = null;
    const dlg = app.dialogs.create({
      title: t('plan.move.title'), eyebrow: name, size: 'sm', kind: 'modal', className: 'plan-move-dlg',
      body: [h('p.plan-pick-hint', t(!options.length ? 'plan.move.nowhere' : targets.best ? 'plan.move.hint' : 'plan.move.none')), options.length ? group : null],
      actions: [cancel, ok], initialFocus: buttons.find((b, i) => options[i].date === selected) || buttons[0] || cancel,
      onClose: () => { const run = after; after = null; if (run) run(); }
    });
    cancel.addEventListener('click', () => dlg.close(false));
    ok.addEventListener('click', () => { if (!selected) return; const to = selected; after = () => override('move', day.date, name, { to }); dlg.close(true); });
    return dlg;
  }

  // ---- no plan: the CTA

  function ctaCard(ctx) {
    const err = ctx.derived.planError && model.activePlan(ctx.state);
    return h('section.card.card-pad-lg.card-signal.plan-cta', { 'aria-labelledby': 'plan-cta-title' },
      h('div.plan-cta-main',
        h('span.eyebrow', t('plan.header.eyebrow')),
        h('h2.plan-cta-title#plan-cta-title', t('plan.cta.title')),
        h('p.plan-cta-text', err ? t('plan.cta.error') : t('plan.cta.text'))),
      h('div.plan-cta-actions',
        h('button.btn.btn-primary.btn-lg', { type: 'button', dataset: { key: 'plan-cta' }, onClick: () => app.dialogs.open('planSetup', { reason: err ? 'regenerate' : 'settings' }) },
          icons.get('plan'), err ? t('plan.cta.errorAction') : t('plan.cta.action'))));
  }

  // ---------------------------------------------------------------- page

  function animateEntry(container, ctx, board) {
    container.querySelectorAll('.plan-lane-fill').forEach((el, i) => motion.fillBar(el, Number(el.getAttribute('data-fill')) || 0, { delay: ctx.animate ? 140 + i * 40 : 0, from: ctx.animate ? 0 : undefined }));
    if (ctx.animate) {
      motion.reveal(container, { selector: ':scope > .plan-anim', stagger: 70 });
      const n = board.querySelector('[data-count-km]');
      if (n) motion.countUp(n, Number(n.getAttribute('data-count-km')), { from: 0, duration: 420, delay: 120, format: v => fmt.km(v) });
    }
    if (weekSlide && !motion.prefersReduced()) {
      const dir = weekSlide;
      board.querySelectorAll('.plan-day').forEach((el, i) => {
        if (typeof el.animate !== 'function') return;
        el.animate([{ opacity: 0, transform: 'translateX(' + (dir * 18) + 'px)' }, { opacity: 1, transform: 'none' }],
          { duration: 280, delay: i * 24, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'backwards' });
      });
      const head = board.querySelector('.plan-week-titles');
      if (head && typeof head.animate === 'function') head.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
    }
    weekSlide = 0;
  }

  app.pages.register('plan', {
    title: 'ui.nav.plan',
    render(container, ctx) {
      if (ctx.reason === 'navigate') {
        const p = ctx.params || {};
        weekOffset = p.date ? model.clampOffset(model.weekOffsetOf(p.date, ctx.today)) : 0;
        weekSlide = 0;
      }
      const stored = model.activePlan(ctx.state);
      const mat = stored && ctx.derived.plan && Array.isArray(ctx.derived.plan.weeks) ? ctx.derived.plan : null;
      const board = weekBoard(ctx);
      board.classList.add('plan-anim');
      const lib = librarySection(ctx);
      lib.classList.add('plan-anim');
      const parts = [];
      mounts.forEach(m => { try { m.destroy(); } catch (e) { /* already gone */ } });
      mounts = [];
      bands = [];
      const notes = UI.planSetup && UI.planSetup.stateNotes ? UI.planSetup.stateNotes() : [];
      if (mat) {
        // 0.6 plan page: header, proposals, next session | paces, week board, overview, library
        const head = planHeader(ctx, stored, mat);
        const props = proposalsCard(ctx);
        const paces = pacesCard(ctx, stored);
        const mid = h('div.grid-main-side.plan-mid', planNextCard(ctx, stored, mat), h('div.plan-side', paces, upcomingCard(ctx)));
        const ov = overviewCard(ctx, stored, mat);
        const finish = finishCard(ctx, stored, mat);
        notes.concat([head, finish, props, mid, board, ov, lib]).forEach(n => { if (n) { n.classList.add('plan-anim'); parts.push(n); } });
        dom.mount(container, parts);
        bands.forEach(([host, draw]) => { try { mounts.push(charts.mount(host, draw)); } catch (err) { console.error('predictionBand', err); } });
        if (flashPaces) { flashPaces = false; motion.flash(paces); }
      } else {
        const cta = ctaCard(ctx);
        cta.classList.add('plan-anim');
        const mid = h('div.grid-main-side.plan-mid.plan-anim', nextCard(ctx),
          h('div.plan-side', availabilityCard(ctx), upcomingCard(ctx)));
        dom.mount(container, notes, cta, board, mid, lib);
      }
      animateEntry(container, ctx, board);

      if (flashDate) {
        const cell = board.querySelector('.plan-day.is-new');
        flashDate = null;
        if (cell && typeof cell.scrollIntoView === 'function' && !ctx.animate) {
          const r = cell.getBoundingClientRect();
          if (r.bottom < 0 || r.top > root.innerHeight) cell.scrollIntoView({ block: 'nearest' });
        }
      }
      if (pendingFocus) {
        const key = pendingFocus;
        pendingFocus = null;
        (root.requestAnimationFrame || setTimeout)(() => {
          const active = root.document.activeElement;
          if (active && active !== root.document.body && container.contains(active)) return;
          let el = null;
          try { el = container.querySelector('[data-key="' + CSS.escape(key) + '"]'); } catch (e) { el = null; }
          if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
        });
      }
    },
    onLeave() {
      mounts.forEach(m => { try { m.destroy(); } catch (e) { /* already gone */ } });
      mounts = [];
      weekSlide = 0; flashDate = null; pendingFocus = null; flashPaces = false;
    }
  });
})(globalThis);
