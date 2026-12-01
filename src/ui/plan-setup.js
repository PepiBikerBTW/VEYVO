/*
 * ui/plan-setup.js - "Vytvořit plán" / "Create a plan": dialog 'planSetup' (VEYVO 0.6).
 * Contract: docs/plan-engine.md (binding; §8 health screening replaces PAR-Q+) and the 0.6 spec §3.2.
 * CSS: styles/pages/plan-setup.css (prefix ps-). i18n namespace 'planSetup' (cs + en).
 *
 * Params: { reason?: 'onboarding' | 'settings' | 'regenerate' | 'beginnerSwitch' | 'screening' }.
 * Steps (lane progress like onboarding), each shown only when it applies (stepsFor):
 *   goal     goal distance incl. Kondice, race date, optional target time, running days
 *            (skipped right after onboarding, which just asked the same)
 *   running  30 min without stopping (level), km per week, longest run in 30 days, hours per week,
 *            injury in the last year (+ the "singles" switch for 5-8.5 h)
 *   race     runners only: the log's race/test candidates ("Byl to běh naplno a ve formě?"),
 *            "Přidat závod" (a real journal run via VeyvoStore.addRun), "Nemám závod"
 *   health   the 7 VEYVO screening questions, before EVERY plan without a valid answer (beginners too),
 *            always for a first marathon and for reason 'regenerate' / 'screening'
 *   first    the first session: time trial / talk test with instructions and a date in 14 days,
 *            or "Test není potřeba" when a race anchors the plan
 *   summary  plan length, phases, sessions per week, the first two weeks, what the planner warns about, the
 *            prediction "Dnes" with its asymmetric 50 % / 80 % range, realism and paces. When no plan is
 *            possible (race too close, too far, not safe) it offers what to change: nothing is a dead end.
 * The preview and "Vytvořit plán" use the same input (planInput) with VeyvoUI.app.plan.createState / .create:
 * one update with one Undo. "Nemám závod" only keeps races out of this plan, it never changes a run.
 *
 * Pure helpers (no DOM, no clock) are exported as VeyvoUI.planSetup and, under Node, module.exports:
 *   draftFromState, stepsFor, testChoice, planInput, summary, fixesFor, screeningStatus, candidateRows,
 *   goalOfDraft, validateStep, testDays, raceDateRange, ...
 */
(function (root) {
  'use strict';

  const Runs = root.VeyvoRuns;
  const I18n = root.VeyvoI18n;
  const Format = root.VeyvoFormat;
  const Fitness = () => root.VeyvoFitness || null;
  const Planner = () => root.VeyvoPlanner || null;

  // ================================================================ 1. pure model

  const SCREENING_VERSION = 1;
  const SCREENING_IDS = Object.freeze(['heart', 'chestPain', 'faintDizzy', 'boneJoint', 'doctorLimit', 'pregnancy', 'recentIllness']);
  const STEPS = Object.freeze(['goal', 'running', 'race', 'health', 'first', 'summary']);
  const GOAL_METERS = Object.freeze({ '5k': 5000, '10k': 10000, half: 21097.5, marathon: 42195 });
  const PRESETS = Object.freeze(['5', '10', '21.1', '42.2', 'fitness', 'custom']);
  const PRESET_KM = Object.freeze({ '5': 5, '10': 10, '21.1': 21.1, '42.2': 42.2 });
  const STD_METERS = Object.freeze([5000, 8045, 10000, 16090, 21097.5, 42195]);
  const RACE_DISTANCES = Object.freeze([5, 10, 21.1, 42.2]);
  const COURSES = Object.freeze(['fast', 'normal', 'hard', 'very']);
  const HOURS = Object.freeze(['lt5', '5to8', 'gt8']);
  const ANCHOR_DAYS = 183;            // contract §3.1 (ANCHOR.maxAgeDays)
  const TEST_WINDOW = 14;             // contract §5.2 `test`: within 14 days, >= 1 day ahead
  const HARD_GAP_DAYS = 2;            // D10: no test within 2 days after a key session or effort >= 8
  const PLAN_WEEKS_MAX = 60;          // contract §7.1
  const HARD_TYPES = Object.freeze(['intervals', 'tempo', 'race', 'test5k']);

  const isKey = v => !!(Runs && Runs.isDateKey(v));
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  /** Nearest standard distance in log distance (contract §4 goalOf). */
  function nearestKey(meters, table) {
    let best = null, bestD = Infinity;
    Object.keys(table).forEach(k => { const d = Math.abs(Math.log(meters / table[k])); if (d < bestD) { bestD = d; best = k; } });
    return best;
  }
  /** Snaps a run distance (km) to a standard distance within ±3 % (5 km: 4.95-5.2 km), or null. */
  function snapStd(km) {
    if (!(km > 0)) return null;
    const m = km * 1000;
    if (m >= 4950 && m <= 5200) return 5000;
    const hit = STD_METERS.find(s => s !== 5000 && Math.abs(m - s) <= s * 0.03);
    return hit || null;
  }

  /** profile.goalDistanceKm -> preset value of the distance segmented. */
  function presetOf(profile) {
    const p = profile || {};
    if (p.goalType === 'fitness') return 'fitness';
    const km = Number(p.goalDistanceKm);
    if (!(km > 0)) return '5';
    if (Math.abs(km - 5) < 0.05) return '5';
    if (Math.abs(km - 10) < 0.05) return '10';
    if (Math.abs(km - 21.0975) < 0.1) return '21.1';
    if (Math.abs(km - 42.195) < 0.1) return '42.2';
    return 'custom';
  }

  function parseNumber(text) {
    const s = String(text == null ? '' : text).trim().replace(/\s+/g, '').replace(',', '.');
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    return Number(s);
  }
  /** '21:02', '1:45:00', '1.45.00', '45' (minutes) -> seconds | null; '' -> undefined. */
  function parseTime(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return undefined;
    let s = raw.replace(/\s+/g, '');
    if (/^\d{1,3}$/.test(s)) return Number(s) * 60;
    s = s.replace(/[.,]/g, ':');
    const v = Format && Format.parseDuration ? Format.parseDuration(s) : null;
    return v === null || v === undefined ? null : v;
  }

  /**
   * raceDateRange(today) -> { min, max }: race dates a plan can be made for. The plan starts next Monday and needs at
   * least two weeks (its second week may hold the race) and at most 60.
   */
  function raceDateRange(today) {
    const start = Runs.addDays(Runs.weekStartOf(today), 7);
    return { min: Runs.addDays(start, 7), max: Runs.addDays(start, 7 * PLAN_WEEKS_MAX - 1) };
  }
  /** Error code of a race date (null = fine): shared by onboarding and the goal step. */
  function raceDateError(date, today) {
    if (!date) return null;
    if (!isKey(date)) return 'race-date-invalid';
    if (!isKey(today)) return null;
    if (!(date > today)) return 'race-date-past';
    const r = raceDateRange(today);
    return date < r.min ? 'raceDateSoon' : date > r.max ? 'raceDateFar' : null;
  }

  /** Goal of a draft: { type, key, meters, raceDate, targetSeconds, km, snapped }. */
  function goalOfDraft(d) {
    if (d.preset === 'fitness') return { type: 'fitness', key: null, meters: null, raceDate: null, targetSeconds: null, km: null, snapped: false };
    const km = d.preset === 'custom' ? parseNumber(d.customKm) : PRESET_KM[d.preset];
    const meters = km > 0 ? km * 1000 : null;
    const key = meters ? nearestKey(meters, GOAL_METERS) : null;
    const target = parseTime(d.target);
    return {
      type: 'race', key, meters: key ? GOAL_METERS[key] : null, raceDate: isKey(d.raceDate) ? d.raceDate : null,
      targetSeconds: isNum(target) && target > 0 ? target : null, km,
      snapped: d.preset === 'custom' && !!meters && Math.abs(Math.log(meters / GOAL_METERS[key])) > 0.03
    };
  }

  /**
   * screeningStatus(safety, today) -> { status: 'none'|'expired'|'cleared'|'notCleared', at, answers }
   * Valid 12 months: while today < at + 1 year (same calendar date). An older question set
   * (version != 1) counts as not answered (contract §8).
   */
  function screeningStatus(safety, today) {
    const sc = safety && safety.screening;
    if (!sc || sc.version !== SCREENING_VERSION || !isKey(sc.at) || !Array.isArray(sc.answers) || sc.answers.length !== SCREENING_IDS.length) {
      return { status: 'none', at: null, answers: null };
    }
    const expires = (Number(sc.at.slice(0, 4)) + 1) + sc.at.slice(4);
    if (isKey(today) && !(today < expires)) return { status: 'expired', at: sc.at, answers: sc.answers.slice() };
    return { status: sc.answers.every(a => a === false) ? 'cleared' : 'notCleared', at: sc.at, answers: sc.answers.slice() };
  }

  /** The draft's screening verdict: 'cleared' | 'notCleared' | 'unanswered'. */
  function screeningOf(d) {
    const a = d.screening || [];
    if (a.length !== SCREENING_IDS.length || a.some(x => x !== true && x !== false)) return 'unanswered';
    return a.every(x => x === false) ? 'cleared' : 'notCleared';
  }

  /** A run in the log counts as a first-marathon signal when none is near the marathon distance. */
  function firstMarathon(d, runs) {
    const g = goalOfDraft(d);
    if (g.key !== 'marathon') return false;
    return !(runs || []).some(r => r && Number(r.distance) >= 42.195 * 0.97);
  }

  /**
   * candidateRows(runs, { today, confirm }) -> [{ run, meters, kind: 'counted'|'suggested', answer }]
   * Log runs that can anchor the plan (contract §3.1): <= 183 days old, before today, a standard
   * distance, course not "very", and type race/test5k or allOut === true ('counted'); a type `run`
   * with effort >= 9 and allOut unknown is only 'suggested' until the runner says it was all-out.
   * answer: the draft's yes/no (true/false) or the stored allOut, else null. Newest first, max 6.
   */
  function candidateRows(runs, options) {
    const o = options || {};
    const confirm = o.confirm || {};
    const out = [];
    (runs || []).forEach(r => {
      if (!r || !isKey(r.date) || !(r.date < o.today)) return;
      if (Runs.daysBetween(r.date, o.today) > ANCHOR_DAYS) return;
      if (r.course === 'very') return;
      const meters = snapStd(Number(r.distance));
      if (!meters || !(r.movingSeconds > 0)) return;
      let kind = null;
      if (r.type === 'race' || r.type === 'test5k' || r.allOut === true) kind = 'counted';
      else if (r.type === 'run' && Number(r.effort) >= 9 && (r.allOut === undefined || r.allOut === null)) kind = 'suggested';
      if (!kind) return;
      const answer = hasOwn(confirm, r.id) ? confirm[r.id] : (r.allOut === true || r.allOut === false ? r.allOut : null);
      out.push({ run: r, meters, kind, answer });
    });
    out.sort((a, b) => (a.run.date < b.run.date ? 1 : a.run.date > b.run.date ? -1 : 0));
    return out.slice(0, 6);
  }

  /** The anchor the draft would use: the newest full-quality candidate (null when none). */
  function anchorOf(d, runs, today) {
    if (d.level === 'beginner' || d.noRace) return null;
    const rows = candidateRows(runs, { today, confirm: d.confirm });
    const ok = rows.filter(r => (r.kind === 'counted' && r.answer !== false) || (r.kind === 'suggested' && r.answer === true));
    // A race or test marked "Spíš ne" stays a floor-only candidate (contract §3.1); it does not
    // replace the first test.
    return ok.length ? ok[0] : null;
  }

  /**
   * stepsFor(draft, { state, today, reason, goal }) -> step keys in order.
   * health: before every plan without a valid answer (a beginner is screened too), always for a first
   * marathon, for 'regenerate' and for 'screening' ("Projít zdravotní otázky znovu").
   * goal: skipped right after onboarding, unless ctx.goal asks for it ("Změnit datum").
   */
  function stepsFor(d, ctx) {
    const c = ctx || {};
    const s = c.state || {};
    const runs = s.runHistory || [];
    if (c.reason === 'screening') return ['health'];
    const st = screeningStatus(s.training && s.training.safety, c.today);
    const healthDue = c.reason === 'regenerate' || firstMarathon(d, runs) || st.status === 'none' || st.status === 'expired';
    return STEPS.filter(k => {
      if (k === 'goal') return c.goal === true || (c.reason !== 'onboarding' && c.reason !== 'beginnerSwitch');
      if (k === 'race') return d.level !== 'beginner';
      if (k === 'health') return healthDue;
      return true;
    });
  }

  /** The screening verdict the plan will use: the draft's answers when asked, else the stored record. */
  function effectiveScreening(d, ctx) {
    const c = ctx || {};
    const asked = (c.steps || stepsFor(d, c)).indexOf('health') >= 0;
    if (asked) return screeningOf(d);
    const st = screeningStatus(c.state && c.state.training && c.state.training.safety, c.today);
    return st.status === 'cleared' ? 'cleared' : st.status === 'notCleared' ? 'notCleared' : 'unanswered';
  }

  /**
   * testChoice(draft, { state, today, reason }) -> { kind: 'timeTrial'|'talkTest'|null, options, reason, anchor }
   *   beginner          -> talkTest only (contract §4 beginner plan)
   *   anchor from a race-> null ("Test není potřeba")
   *   screening cleared -> timeTrial (a talk test can be chosen instead)
   *   any "yes" / none  -> talkTest only, the doctor note (no all-out session anywhere, §8)
   */
  function testChoice(d, ctx) {
    const c = ctx || {};
    const runs = Runs.countedRuns((c.state && c.state.runHistory) || []);
    if (d.level === 'beginner') return { kind: 'talkTest', options: ['talkTest'], reason: 'beginner', anchor: null };
    const anchor = anchorOf(d, runs, c.today);
    if (anchor) return { kind: null, options: [], reason: 'anchor', anchor };
    const screening = effectiveScreening(d, c);
    if (screening === 'cleared') {
      const kind = d.testKind === 'talkTest' ? 'talkTest' : 'timeTrial';
      return { kind, options: ['timeTrial', 'talkTest'], reason: 'cleared', anchor: null };
    }
    return { kind: 'talkTest', options: ['talkTest'], reason: screening === 'notCleared' ? 'screening' : 'unanswered', anchor: null };
  }

  /**
   * testDays(today, { days, runs, count }) -> { days: [{ date, weekday, isRunDay, blocked }], preferred }
   * The days of VeyvoPlanner.testWindow(today) (contract §5.2 `test`: from tomorrow, within 14 days,
   * no later than the Sunday of plan week 1), so every offered day is one the planner keeps; count
   * overrides the length (14 without the planner). planStart: the start of the plan when it is delayed
   * (illness); own: the planner's own pick (not asked for with accepts); accepts(date): false blocks a day the planner
   * would not keep (an all-out effort or a break too close). blocked: within 2 days after a key session or a run
   * with effort >= 8 (D10), or too close before the race (o.raceDate, o.kind: a time trial needs 10 days,
   * a talk test only stays off its eve). preferred: the first running day that is not blocked, or null.
   */
  function testDays(today, options) {
    const o = Object.assign({}, options || {});
    const P = Planner();
    let first = 1;
    if (!o.count && P && typeof P.testWindow === 'function') {
      const range = P.testWindow(today, o.planStart);
      o.count = Runs.daysBetween(today, range.to);
      if (isKey(o.planStart)) first = Math.max(1, Runs.daysBetween(today, o.planStart)); // a delayed plan: no test before it starts
    }
    const daysOn = Array.isArray(o.days) && o.days.length ? o.days : [0, 1, 2, 3, 4, 5, 6];
    const rule = (P && P.PARAMS && P.PARAMS.test) || {};
    const gap = o.kind === 'talkTest' ? 1 : rule.raceGapDays || 10;
    const hard = new Set((o.runs || []).filter(r => r && isKey(r.date) && (Number(r.effort) >= 8 || HARD_TYPES.indexOf(r.type) >= 0)).map(r => r.date));
    const out = [];
    for (let i = first; i <= (o.count || TEST_WINDOW); i++) {
      const date = Runs.addDays(today, i);
      const weekday = Runs.weekdayIndex(date);
      let blocked = false;
      for (let k = 1; k <= HARD_GAP_DAYS; k++) if (hard.has(Runs.addDays(date, -k))) blocked = true;
      const race = isKey(o.raceDate) && Runs.daysBetween(date, o.raceDate) <= gap;
      if (date !== o.own && !blocked && !race && typeof o.accepts === 'function' && !o.accepts(date)) blocked = true;
      out.push({ date, weekday, isRunDay: daysOn.indexOf(weekday) >= 0, blocked: blocked || race, race });
    }
    const pick = out.find(x => x.isRunDay && !x.blocked) || out.find(x => !x.blocked);
    return { days: out, preferred: pick ? pick.date : null };
  }

  /** Editable draft from the stored state (+ derived inputs when available). */
  function draftFromState(state, ctx) {
    const c = ctx || {};
    const s = state || {};
    const p = s.profile || {};
    const tr = s.training || {};
    const intake = tr.intake || {};
    const today = c.today;
    const runs = s.runHistory || [];
    const preset = presetOf(p);
    const km = Number(p.goalDistanceKm);
    // weekly km: the log value when >= 4 complete weeks exist (contract §3.4), else the intake, else empty
    // Anything declared over 30 days ago is asked again: never prefilled and never given a new date.
    const S = root.VeyvoStore;
    const declared = S.freshIntake(intake, today);
    const dateOf = field => S.intakeDate(intake, field);
    let weekly = null, weeklySource = null, weeksUsed = 0, weeklyAt = null, weeklyOld = null;
    const F = Fitness();
    const fromDerived = c.derived && c.derived.fitness && c.derived.fitness.weeklyKm;
    let typical = fromDerived || null;
    if (!typical && F && typeof F.typicalWeeklyKm === 'function') {
      try { typical = F.typicalWeeklyKm(runs, today, { declaredKm: null }); } catch (e) { typical = null; }
    }
    if (typical && typical.source === 'log' && isNum(typical.km)) { weekly = Math.round(typical.km); weeklySource = 'log'; weeksUsed = typical.weeksUsed || 0; }
    else if (isNum(declared.weeklyKm)) { weekly = declared.weeklyKm; weeklySource = 'intake'; weeklyAt = dateOf('weeklyKm'); }
    else if (isNum(intake.weeklyKm)) weeklyOld = { km: intake.weeklyKm, at: dateOf('weeklyKm') };
    // longest run in the last 30 days (any completion; contract §3.4 / R2)
    let longest = null, longestSource = null, longestAt = null, longestOld = null;
    const lr = longestIn30(runs, today);
    if (lr) { longest = Math.round(lr.km * 10) / 10; longestSource = 'log'; longestAt = lr.date; }
    else if (isNum(declared.longestKm)) { longest = declared.longestKm; longestSource = 'intake'; longestAt = dateOf('longestKm'); }
    else if (isNum(intake.longestKm)) longestOld = { km: intake.longestKm, at: dateOf('longestKm') };
    const plan = tr.plan;
    const st = screeningStatus(tr.safety, today);
    return {
      preset,
      customKm: preset === 'custom' && km > 0 ? Format.number(km, { maxDecimals: 3, grouping: false }) : '',
      raceDate: p.goalType === 'fitness' ? '' : (isKey(p.raceDate) && (!today || p.raceDate > today) ? p.raceDate : ''),
      target: isNum(p.targetSeconds) && p.targetSeconds > 0 ? Format.duration(p.targetSeconds) : '',
      days: Array.isArray(p.days) && p.days.length ? p.days.slice().sort((a, b) => a - b) : [1, 3, 6],
      level: c.reason === 'beginnerSwitch' ? 'beginner' : (intake.level === 'runner' || intake.level === 'beginner' ? intake.level : null),
      weeklyKm: weekly, weeklySource, weeksUsed, weeklyAt, weeklyOld,
      longestKm: longest, longestSource, longestAt, longestOld,
      weeklyHours: HOURS.indexOf(intake.weeklyHours) >= 0 ? intake.weeklyHours : null,
      injury: intake.injury === true || intake.injury === false ? intake.injury : null,
      singles: !!(plan && plan.inputs && plan.inputs.singles),
      confirm: {},
      noRace: false,
      screening: st.status === 'cleared' || st.status === 'notCleared' ? st.answers.slice() : SCREENING_IDS.map(() => null),
      testKind: null,
      testDate: null
    };
  }

  /** The longest run of the last 30 days: { km, runId, date } or null (VeyvoFitness.longestRecent, so a GPS error the engine ignores is not prefilled). */
  function longestIn30(runs, today) {
    if (!isKey(today)) return null;
    const F = Fitness();
    const list = Runs.countedRuns(runs || []);
    if (F && typeof F.longestRecent === 'function') {
      const lr = F.longestRecent(list, today, 30);
      const run = lr ? list.find(r => r.id === lr.runId) : null;
      return lr ? { km: lr.km, runId: lr.runId, date: run ? run.date : today } : null;
    }
    const from = Runs.addDays(today, -30);
    let best = null;
    list.forEach(r => { if (r.date >= from && r.date < today && Number(r.distance) > (best ? best.km : 0)) best = { km: Number(r.distance), runId: r.id, date: r.date }; });
    return best;
  }

  /** Canonical key of a draft (dirty check, summary cache). */
  function draftKey(d) { return JSON.stringify(d); }

  const goalKm = d => (d.preset === 'custom' ? parseNumber(d.customKm) : PRESET_KM[d.preset]) || 0;

  /**
   * validateStep(step, draft, { today }) -> { field: code } (empty = ok). Codes resolve to
   * planSetup.error.<code>, else store.error.<code>.
   */
  function validateStep(step, d, ctx) {
    const c = ctx || {};
    const e = {};
    if (step === 'goal') {
      if (d.preset === 'custom') { const km = parseNumber(d.customKm); if (!(km >= 1 && km <= 100)) e.distance = 'goal-distance-invalid'; }
      if (d.preset !== 'fitness') {
        if (d.raceDate) {
          const bad = raceDateError(d.raceDate, c.today);
          if (bad) e.raceDate = bad;
        }
        const t = parseTime(d.target);
        if (t === null) e.target = 'targetFormat';
        else if (isNum(t) && (t < 60 || t > 172800)) e.target = 'target-invalid';
        else if (isNum(t) && Runs.worldRecordSeconds && goalKm(d) > 0 && t < Runs.worldRecordSeconds(goalKm(d))) e.target = 'target-implausible';
      }
      if (!Array.isArray(d.days) || !d.days.length) e.days = 'days-invalid';
    } else if (step === 'running') {
      if (d.level !== 'runner' && d.level !== 'beginner') e.level = 'levelRequired';
      if (!isNum(d.weeklyKm)) e.weeklyKm = 'weeklyKmRequired';
      if (!d.weeklyHours) e.weeklyHours = 'hoursRequired';
      if (d.injury !== true && d.injury !== false) e.injury = 'injuryRequired';
    } else if (step === 'health') {
      if (screeningOf(d) === 'unanswered') e.screening = 'screeningUnanswered';
    } else if (step === 'first') {
      const tc = c.test || testChoice(d, c);
      if (tc.kind && !tc.fixedDate && !isKey(d.testDate)) e.testDate = 'testDateRequired';
    }
    return e;
  }

  /** Profile patch for VeyvoStore.setProfile from the goal step. */
  function profilePatch(d, profile) {
    const p = profile || {};
    const g = goalOfDraft(d);
    const patch = { days: d.days.slice().sort((a, b) => a - b) };
    if (g.type === 'fitness') {
      Object.assign(patch, { goalType: 'fitness', raceDate: null });
    } else {
      let km = g.km;
      // keep the stored half/marathon value (21.098 / 42.195) when the preset matches it
      if (d.preset === '21.1' && Math.abs(Number(p.goalDistanceKm) - 21.0975) < 0.1) km = Number(p.goalDistanceKm);
      if (d.preset === '42.2' && Math.abs(Number(p.goalDistanceKm) - 42.195) < 0.1) km = Number(p.goalDistanceKm);
      Object.assign(patch, { goalType: 'race', goalDistanceKm: km, raceDate: g.raceDate, targetSeconds: g.targetSeconds });
    }
    return patch;
  }

  /** Intake patch for VeyvoStore.setIntake. A prefilled value keeps the day it was true (the run, the old answer); a typed one is from today. */
  function intakePatch(d, today) {
    const at = (source, date) => (source && isKey(date) ? date : today);
    return {
      weeklyKmAt: at(d.weeklySource, d.weeklyAt), longestKmAt: at(d.longestSource, d.longestAt),
      level: d.level, weeklyKm: isNum(d.weeklyKm) ? d.weeklyKm : null, longestKm: isNum(d.longestKm) ? d.longestKm : null,
      weeklyHours: d.weeklyHours, injury: d.injury, at: today
    };
  }

  /**
   * planInput(draft, { state, today, steps }) -> the input of VeyvoUI.app.plan.create / createState. allOut holds
   * only what the runner answered here; "Nemám závod" is noRace and changes no run.
   */
  function planInput(d, ctx) {
    const c = ctx || {};
    const steps = c.steps || stepsFor(d, c);
    const runs = (c.state && c.state.runHistory) || [];
    const input = {
      allOut: Object.assign({}, d.confirm), noRace: !!d.noRace, intake: intakePatch(d, c.today),
      singles: !!d.singles && d.weeklyHours === '5to8', acceptInitial: true
    };
    delete input.intake.at;
    if (steps.indexOf('goal') >= 0) input.profile = profilePatch(d, c.state && c.state.profile);
    if (steps.indexOf('health') >= 0 && screeningOf(d) !== 'unanswered') {
      input.screening = d.screening.slice();
      if (firstMarathon(d, runs)) input.firstMarathonAdvice = true;
    }
    if (d.doctorConfirmed === true) input.doctorConfirmed = true;
    if (d.testKind === 'talkTest') input.testKind = 'talkTest';
    if (isKey(d.testDate)) input.testDate = d.testDate;
    return input;
  }

  /**
   * summary(draft, { state, today, locale, steps }) -> preview of the plan "Vytvořit plán" would make:
   *   { ok, errors: [{ code, params }], warnings, plan, assessment, weeks, startDate, endDate,
   *     phases: [{ phase, weeks }], perWeek, firstWeeks: [{ start, index, phase, kind, sessions: [...] }],
   *     prediction, realism, zones, test, anchor, doctor, accepted }
   * The same code path as the real write (VeyvoUI.app.plan.createState), so nothing differs from the plan made.
   */
  function summary(d, ctx) {
    const c = ctx || {};
    const F = Fitness(), P = Planner();
    const api = root.VeyvoUI && root.VeyvoUI.app && root.VeyvoUI.app.plan;
    if (!F || !P || !api || typeof api.createState !== 'function') return { ok: false, errors: [{ code: 'planner-unavailable', params: {} }], warnings: [] };
    const today = c.today;
    const made = api.createState(c.state, planInput(d, c), today);
    if (!made.ok) return { ok: false, errors: made.errors.slice(), warnings: made.warnings || [] };
    const s = made.state, plan = clone(made.plan);
    let assessment = null, materialized = null;
    const runs = Runs.countedRuns(s.runHistory);
    try {
      assessment = F.assess({ runs, profile: s.profile, training: s.training, today });
      if (!assessment.accepted && d.noRace) assessment = Object.assign({}, assessment, { anchor: null, candidateScore: null, goal: null, realism: null, zones: null, predictions: {} });
      materialized = P.materialize({ plan, assessment, runs, training: s.training, profile: s.profile, recoveryLogs: s.recoveryLogs || [], plannedWorkouts: s.plannedWorkouts || [], today, locale: c.locale });
    } catch (err) {
      return { ok: false, errors: [{ code: 'planner-failed', params: {} }], warnings: made.warnings || [], error: err };
    }
    const doctor = P.screeningYes(s.training.safety).length > 0 && !P.screeningStatus(s.training.safety, today).cleared;
    const phases = [];
    plan.weeks.forEach(w => { const last = phases[phases.length - 1]; if (last && last.phase === w.phase) last.weeks += 1; else phases.push({ phase: w.phase, weeks: 1, start: w.start }); });
    const sessionsOf = days => (days || []).filter(x => x && x.session).map(x => ({
      date: x.date, type: x.session.type, key: !!x.session.key, nameKey: x.session.nameKey, params: x.session.params,
      name: x.session.workout && x.session.workout.name ? x.session.workout.name : null
    }));
    const firstWeeks = [];
    const pre = materialized && materialized.pre ? sessionsOf(materialized.pre.days) : [];
    if (pre.length) firstWeeks.push({ start: null, index: -1, phase: 'test', kind: 'test', sessions: pre });
    ((materialized && materialized.weeks) || []).slice(0, 2).forEach(w => firstWeeks.push({ start: w.start, index: w.index, phase: w.phase, kind: w.kind, targetKm: w.targetKm, sessions: sessionsOf(w.days) }));
    const perWeek = firstWeeks.filter(w => w.index >= 0).reduce((m, w) => Math.max(m, w.sessions.length), 0) || plan.inputs.days.length;
    return {
      ok: true, errors: [], warnings: made.warnings || [], plan, assessment, materialized,
      weeks: plan.weeks.length, startDate: plan.startDate, endDate: Runs.addDays(plan.weeks[plan.weeks.length - 1].start, 6),
      phases, perWeek, firstWeeks,
      prediction: doctor ? null : assessment.goal || null, realism: doctor ? null : assessment.realism || null, zones: assessment.zones || null, accepted: assessment.accepted || null,
      test: plan.test || null, anchor: anchorOf(d, runs, today), status: assessment.status,
      doctor
    };
  }

  /**
   * fixesFor(errors) -> what the runner can change when no plan is possible: { days, test, dates: [date], goals:
   * ['half', ..., 'fitness'], date: true, doctor: true ("a doctor cleared me"), birthYear: true }. Never empty for a known error, so the summary is no dead end.
   */
  function fixesFor(errors) {
    const out = { date: false, days: false, test: false, doctor: false, birthYear: false, dates: [], goals: [] };
    (errors || []).forEach(e => {
      const p = (e && e.params) || {};
      if (e.code === 'noDays' || e.code === 'beginnerDays' || e.code === 'days-invalid') out.days = true;
      else if (e.code === 'minDays') { out.days = true; out.goals = (p.alternatives || ['fitness']).slice(); }
      else if (e.code === 'doctorFirst') { out.doctor = true; out.goals = (p.alternatives || ['fitness']).slice(); }
      else if (e.code === 'ageMin') out.birthYear = true;
      else if (/^test-date-/.test(e.code)) out.test = true;
      else if (e.code === 'raceUnsafe') {
        out.date = true;
        if (isKey(p.earliestRaceDate)) out.dates.push(p.earliestRaceDate);
        out.goals = (p.alternatives || ['fitness']).slice();
      } else if (/^race/.test(e.code)) { out.date = true; if (out.goals.indexOf('fitness') < 0) out.goals.push('fitness'); }
    });
    return out;
  }
  /** The draft with one of these changes applied (a new object). */
  function applyFix(d, fix) {
    const out = Object.assign({}, d, { testDate: null });
    if (fix.date) out.raceDate = fix.date;
    if (fix.doctor) out.doctorConfirmed = true;
    if (fix.goal) {
      out.preset = { '5k': '5', '10k': '10', half: '21.1', marathon: '42.2', fitness: 'fitness' }[fix.goal];
      out.target = '';
      if (fix.goal === 'fitness') out.raceDate = '';
    }
    return out;
  }

  /**
   * firstTest(draft, ctx) -> testChoice() corrected by what the planner really schedules: { kind, options, reason,
   * anchor, raceDate }. reason 'volume': too little running for 5 km all-out; 'noRoom': the race leaves no day for
   * a test; 'accepted': the paces already confirmed are used.
   */
  function firstTest(d, ctx) {
    const c = ctx || {};
    const tc = testChoice(d, c);
    const pre = summary(Object.assign({}, d, { testDate: null, testKind: null }), c);
    if (!pre.ok) return tc;
    const raceDate = pre.plan.goal && pre.plan.goal.type === 'race' ? pre.plan.goal.raceDate : null;
    if (!pre.plan.test) return { kind: null, options: [], reason: tc.anchor ? 'anchor' : pre.accepted ? 'accepted' : 'noRoom', anchor: tc.anchor, raceDate };
    // after a break the planner puts the test behind the usual window: that day is fixed, not chosen
    const at = String(pre.plan.test.sessionId || '').slice(5);
    const P = Planner();
    const late = isKey(at) && P && typeof P.testWindow === 'function' && at > P.testWindow(c.today, pre.plan.startDate).to;
    const fixed = { own: at, planStart: (pre.warnings || []).some(w => w && w.code === 'startDelayed') ? pre.plan.startDate : null };
    if (late) fixed.fixedDate = at;
    if (!tc.kind) return Object.assign({}, tc, { kind: pre.plan.test.kind, options: [pre.plan.test.kind], anchor: null, raceDate }, fixed);
    if (tc.kind === 'timeTrial' && pre.plan.test.kind === 'talkTest') return Object.assign({ kind: 'talkTest', options: ['talkTest'], reason: 'volume', anchor: null, raceDate }, fixed);
    return Object.assign({}, tc, { raceDate }, fixed);
  }

  const model = Object.freeze({
    SCREENING_VERSION, SCREENING_IDS, STEPS, PRESETS, GOAL_METERS, RACE_DISTANCES, COURSES, HOURS,
    presetOf, parseTime, parseNumber, snapStd, goalOfDraft, screeningStatus, screeningOf, firstMarathon,
    candidateRows, anchorOf, stepsFor, effectiveScreening, testChoice, testDays, raceDateRange, raceDateError,
    draftFromState, draftKey, validateStep, profilePatch, intakePatch, planInput, summary, fixesFor, applyFix, firstTest, longestIn30
  });

  // ================================================================ texts (namespace 'planSetup')

  const MESSAGES = {
    cs: {
      title: 'Vytvořit plán',
      titleRegenerate: 'Nový plán',
      titleScreening: 'Zdravotní otázky',
      eyebrow: 'Tréninkový plán',
      progress: 'Postup nastavení plánu',
      stepOf: 'Krok {n} z {total}',
      steps: { goal: 'Cíl', running: 'Běhání', race: 'Závod', health: 'Zdraví', first: 'Start', summary: 'Shrnutí' },
      goal: {
        title: 'Na co se připravuješ',
        lead: 'Plán se rozvrhne do týdnů podle cíle a dnů, kdy můžeš běhat.',
        distance: 'Cíl', fitness: 'Kondice', custom: 'Vlastní', customLabel: 'Vlastní vzdálenost v km',
        fitnessHint: 'Kondice: plán bez závodu, tempa z tvé aktuální výkonnosti.',
        customHint: 'Plán se připraví na nejbližší běžnou vzdálenost: {distance}.',
        raceDate: 'Datum závodu', raceDateHint: 'Plán se podle něj rozvrhne do týdnů. Bez data navrhneme obvyklou délku plánu.',
        target: 'Cílový čas', targetHint: 'Nepovinné. Tempa plánu podle něj nepočítáme, jen ukážeme, jak je reálný.',
        days: 'Kdy můžeš běhat'
      },
      running: {
        title: 'Tvoje běhání',
        lead: 'Podle odpovědí nastavíme začátek plánu. Zůstanou v zařízení (a zašifrované v záloze, když si ji zapneš).',
        continuous: 'Uběhneš 30 minut bez zastavení?',
        continuousNo: 'Plán začne střídáním běhu a chůze, dokud neuběhneš 30 minut v kuse. Vychází z britského programu Couch to 5K.',
        weeklyKm: 'Kolik km týdně teď naběháš?',
        weeklyLog: { one: 'Předvyplněno z tvých zápisů za poslední {n} týden.', few: 'Předvyplněno z tvých zápisů za poslední {n} týdny.', many: 'Předvyplněno z tvých zápisů za posledních {n} týdne.', other: 'Předvyplněno z tvých zápisů za posledních {n} týdnů.' },
        weeklyHint: 'Průměr posledních týdnů. Plán podle něj nastaví první týden.',
        longest: 'Nejdelší běh za poslední měsíc',
        longestLog: 'Předvyplněno z tvých zápisů.',
        declared: 'Zadáno {date}.',
        declaredOld: 'Naposledy zadáno {km} ({date}). To už je přes 30 dní, zadej prosím současný stav.',
        declaredUndated: 'Naposledy zadáno {km}. Nevíme kdy, zadej prosím současný stav.',
        longestHint: 'První dlouhý běh v plánu bude nejvýš o 10 % delší.',
        hours: 'Kolik času týdně můžeš běhat?',
        hoursOpt: { lt5: 'do 5 h', '5to8': '5–8,5 h', gt8: 'nad 8,5 h' },
        singles: 'Víc klidnějších rychlých tréninků místo jednoho tvrdého',
        singlesHint: 'Dva až tři týdně. Úseky běžíš o kousek volněji než tempo, které vydržíš asi hodinu. Jen pro 5–8,5 h týdně.',
        injury: 'Zastavilo tě za poslední rok v běhání nějaké zranění?',
        injuryHint: 'Po zranění zařadíme odlehčovací týden častěji, každý třetí.'
      },
      race: {
        title: 'Nedávný závod',
        lead: 'Nejpřesnější start dává čas ze závodu nebo testu naplno za posledních 6 měsíců.',
        row: '{distance} za {time}, {date}',
        effort: 'úsilí {effort}/10',
        question: 'Byl to běh naplno a ve formě?',
        none: 'V zápisech za posledních 6 měsíců žádný závod ani test nevidíme.',
        using: 'Plán vyjde z: {race}.',
        notUsing: 'Bez závodu začne plán testem.',
        add: 'Přidat závod', addTitle: 'Závod, který v deníku chybí',
        distance: 'Vzdálenost', time: 'Čas', date: 'Datum', course: 'Trať', allOut: 'Naplno a ve formě?',
        courseOpt: { fast: 'Rychlá', normal: 'Běžná', hard: 'Náročná', very: 'Velmi náročná' },
        courseVery: 'Velmi náročná trať se do odhadu nepočítá.',
        save: 'Uložit závod', saved: 'Závod je uložený v deníku.',
        noRace: 'Nemám závod', skip: 'Pro tento plán ho nepoužít', useAgain: 'Použít závod',
        skipped: 'Závod zůstává v deníku, tenhle plán ho ale nepoužije a začne testem.',
        yes: 'Ano', no: 'Spíš ne'
      },
      screening: {
        title: 'Zdraví',
        intro: 'Než sestavíme plán, odpověz na 7 krátkých otázek o zdraví. Odpovědi zůstanou v zařízení (a zašifrované v záloze, když si ji zapneš).',
        doctor: 'Než začneš s maximálním výkonem, poraď se s lékařem. Do té doby plán vychází z úsilí, bez testu naplno.',
        again: 'Projít zdravotní otázky znovu',
        expired: 'Zdravotní otázky jsou starší než rok. Projdi je prosím znovu.',
        cleared: 'Díky. Plán může obsahovat i tréninky naplno.',
        firstMarathon: 'Před přípravou na první maraton doporučujeme prohlídku u lékaře, zvlášť pokud máš nemoc srdce, bolest na hrudi nebo omdlení při námaze, nebo pokud v rodině někdo náhle zemřel před 50. rokem.',
        yes: 'Ano', no: 'Ne',
        q: {
          heart: 'Máš srdeční onemocnění zjištěné lékařem?',
          chestPain: 'Bolí tě někdy na hrudi, v klidu nebo při námaze?',
          faintDizzy: 'Došlo u tebe za posledních 12 měsíců k omdlení nebo silné závrati?',
          boneJoint: 'Máš potíže s kostmi, klouby nebo zády, které se při pohybu zhoršují?',
          doctorLimit: 'Doporučil ti lékař omezit pohyb nebo se vyhnout velké zátěži?',
          pregnancy: 'Jsi těhotná nebo jsi v posledních 6 měsících rodila?',
          recentIllness: 'Máš teď horečku nebo jinou akutní nemoc, nebo se z ní ještě zotavuješ (posledních 14 dní)?'
        },
        saved: 'Odpovědi jsou uložené.', savedYes: 'Odpovědi jsou uložené. Plán teď nemá žádný výkon naplno.',
        doctorTitle: 'Nejdřív k lékaři', doctorPlan: 'Podle tvých odpovědí na zdravotní otázky je plán bez výkonu naplno. Než začneš s maximálním výkonem, poraď se s lékařem.',
        doctorNoPlan: 'Než začneš s maximálním výkonem, poraď se s lékařem.',
        missingTitle: 'Zdravotní otázky', missing: 'Plán je zatím bez výkonu naplno. Odpověz na 7 otázek o zdraví a plán se podle nich upraví.', start: 'Odpovědět na otázky',
        disclaimer: 'VEYVO není zdravotnický prostředek a nenahrazuje lékaře. Plán je obecné doporučení.',
        regenerate: 'Přepočítat plán'
      },
      first: {
        title: 'První trénink',
        lead: 'Plán stojí na tvé aktuální výkonnosti, ne na cíli. Proto začíná krátkým testem.',
        kind: 'Druh testu',
        timeTrial: 'Kontrolní test 5 km', talkTest: 'Test 20 min konverzačně',
        timeTrialHow: 'Rozklus 15 min, 5 km naplno, výklus.',
        talkTestHow: '20 min tak, aby šlo mluvit; chůze je v pořádku.',
        timeTrialWhy: 'Z výsledku spočítáme tempa. Potvrdíš je a plán se rozběhne.',
        talkTestWhy: 'Podle testu nastavíme úsilí. Plán se spustí, jakmile test zapíšeš.',
        notNeeded: 'Test není potřeba. Plán vychází z: {race}.', accepted: 'Test není potřeba. Plán vychází z temp, která už máš potvrzená.',
        afterBreak: 'Test přijde až později, v plánu je na {date}. Do té doby plán počítá s klidným během.',
        noRoom: 'Závod je moc blízko na to, aby se před něj vešel test. Plán proto jede podle pocitu.',
        volume: 'Na test 5 km naplno je zatím naběháno málo, plán proto začne klidným testem.',
        beginner: 'Na začátek stačí klidný test. Tempa ani časy po tobě plán nechce.',
        date: 'Kdy test poběžíš',
        dateHint: 'Dva dny po těžkém běhu a těsně před závodem test nenabízíme.',
        runDay: 'běžecký den', restDay: 'volno', blocked: 'po těžkém běhu', blockedRace: 'těsně před závodem',
        pick: '{date}, {flags}'
      },
      summary: {
        title: 'Shrnutí',
        lead: 'Takhle bude plán vypadat. Upravit ho můžeš kdykoli.',
        weeksUnit: { one: 'týden', few: 'týdny', many: 'týdne', other: 'týdnů' },
        range: '{from} – {to}',
        perWeekUnit: { one: 'trénink týdně', few: 'tréninky týdně', many: 'tréninku týdně', other: 'tréninků týdně' },
        phases: 'Fáze plánu',
        firstWeeks: 'První dva týdny',
        testWeek: 'Před startem plánu',
        week: 'Týden {n}',
        noSessions: 'Bez tréninku',
        notes: 'Dobré vědět',
        changeDate: 'Změnit datum', moveTo: 'Posunout závod na {date}', changeDays: 'Upravit běžecké dny', changeTest: 'Vybrat jiný den testu',
        goalOpt: { '5k': 'Plán na 5 km', '10k': 'Plán na 10 km', half: 'Plán na půlmaraton', marathon: 'Plán na maraton', fitness: 'Plán Kondice bez závodu' },
        doctorCleared: 'Lékař běh schválil', fixBirthYear: 'Opravit rok narození',
        fix: 'Co můžeš změnit',
        prediction: 'Odhad na dnes',
        predictionNone: 'Odhad času ukážeme po prvním testu naplno.', predictionEffort: 'Odhad času zatím neukazujeme: plán jede podle pocitu.',
        predictionDoctor: 'Odhad času po odpovědi „ano“ neukazujeme. Nejdřív se poraď s lékařem.',
        predictionBeginner: 'Odhad času zatím neukazujeme: plán jede podle pocitu.',
        likely: 'pravděpodobně', possible: 'možné rozpětí',
        realism: { realistic: 'Cíl je realistický', ambitious: 'Cíl je ambiciózní', unrealistic: 'Cíl je pro tento blok nereálný' },
        paces: 'Tempa',
        replaces: 'Současný plán se uloží do historie a nahradí ho nový.',
        beginner: 'Doporučujeme plán podle úsilí.',
        beginnerText: 'Test ukázal, že ti víc sedne start podle úsilí, bez cílových temp. Plán jsme podle toho upravili.',
        create: 'Vytvořit plán',
        created: 'Plán je připravený.'
      },
      error: {
        'planner-unavailable': 'Generátor plánu teď není k dispozici. Zkus to prosím po aktualizaci aplikace.',
        'planner-failed': 'Plán se nepodařilo sestavit. Zkus upravit odpovědi.',
        ageMin: 'Plány jsou pro běžce od {min} let. Zkontroluj rok narození v Nastavení.',
        minDays: 'Na tenhle cíl jsou potřeba aspoň {need} běžecké dny v týdnu. Přidej den, nebo zvol jiný cíl.',
        doctorFirst: 'Kvůli odpovědím na zdravotní otázky plán na půlmaraton ani maraton nevytvoříme, dokud ti lékař trénink nepovolí. Do té doby nabízíme kratší cíl.',
        levelRequired: 'Vyber Ano nebo Ne.',
        weeklyKmRequired: 'Zadej, kolik km týdně naběháš (i 0).',
        hoursRequired: 'Vyber, kolik času týdně máš.',
        injuryRequired: 'Vyber Ano nebo Ne.',
        screeningUnanswered: 'Odpověz prosím na všech 7 otázek.',
        testDateRequired: 'Vyber den testu.',
        raceDateFar: 'Datum závodu je dál než 60 týdnů. Plán může mít nejvýš 60 týdnů.',
        raceDateSoon: 'Do tohoto data se plán nevejde: potřebuje aspoň dva týdny od příštího pondělí. Zvol pozdější datum, nebo ho nech prázdné.',
        'target-implausible': 'Tenhle čas by byl rychlejší než světový rekord. Zkontroluj vzdálenost a čas; hodiny piš jako 1:45:00.',
        'test-date-invalid': 'Na vybraný den test naplánovat nejde. Vyber jiný den.',
        'test-date-blocked': 'Vybraný den je moc brzy po těžkém běhu. Vyber jiný den testu.',
        'planner-missing': 'Generátor plánu teď není k dispozici. Zkus to prosím po aktualizaci aplikace.',
        targetFormat: 'Čas zadej jako 21:02 nebo 1:45:00.',
        timeRequired: 'Zadej čas závodu.',
        dateRequired: 'Zadej datum závodu.',
        dateFuture: 'Závod nemůže být v budoucnu.',
        tooOld: 'Závod starší než 6 měsíců se do odhadu nepočítá.'
      },
      health: {
        until: 'Do {date} zůstává plán takto opatrný.',
        stop: { title: 'Stop: s touto bolestí neběhej', text: 'Bolest se vrací a plán kvůli ní nemá žádný trénink. Zajdi za lékařem nebo fyzioterapeutem.' },
        pain: { title: 'Bolest: zatím bez běhu', text: 'Trénink se vrátí, až bolest pomine. Když nepomáhá pár dní klidu, zajdi za lékařem nebo fyzioterapeutem.' },
        painReturn: { title: 'Návrat po bolesti', text: 'Zatím jen krátké klidné běhy. Když se bolest ozve, přestaň.' },
        ill: { title: 'Nemoc: dnes volno', text: 'S horečkou nebo nemocí se neběhá. Plán se přizpůsobí.' },
        illReturn: { title: 'Návrat po nemoci', text: 'Zatím jen klidné běhy, bez rychlých a dlouhých tréninků.' },
        doctor: { title: 'Nejdřív k lékaři', text: 'Kvůli odpovědím na zdravotní otázky je plán lehčí a bez rychlých tréninků, dokud ti lékař trénink nepovolí.' },
        other: { title: 'Zdraví', text: 'Plán je teď kvůli zdraví lehčí.' },
        painClear: 'Bolest odezněla', painClearTitle: 'Opravdu tě už nic nebolí?', painClearBody: 'Potvrď, jen když chodíš i poklusáváš úplně bez bolesti. Plán začne krátkými klidnými běhy.',
        doctorClear: 'Lékař běh schválil', doctorClearTitle: 'Schválil ti lékař běh?', doctorClearBody: 'Potvrď, jen když lékař ví o tvých odpovědích a s během souhlasí. Výkon naplno v plánu zůstane vypnutý, dokud je některá odpověď „ano“.'
      },
      testRun: {
        title: 'Byl to ten test?',
        text: '{date} máš zapsaný běh {distance} za {time}. Na ten den byl v plánu: {test}.',
        longer: 'Záznam je delší než 5 km, zeptáme se na čas samotných 5 km.',
        short: 'Na test 5 km je tento běh krátký. Když test nevyšel, potvrď, že to nebyl on.',
        yes: 'Ano, byl to test naplno', no: 'Ne, jiný běh',
        missedTitle: 'Proběhl test?',
        missedText: 'Test byl v plánu {date}, ale žádný běh z toho dne tu zatím není. Jestli proběhl, zapiš ho, nebo počkej, až se běh načte ze Stravy nebo Apple Zdraví. Nový test zatím neplánujeme.',
        missedLog: 'Ano, zapsat test', missedNo: 'Ne, neproběhl',
        attempted: 'Z testu zatím nejsou tempa', open: 'Otevřít zapsaný běh',
        time: 'Čas samotných 5 km', save: 'Uložit test',
        timeText: 'Běh měří {distance} za {time}. Rozdělíme ho na test 5 km a zbytek jako klidný běh, kilometry zůstanou.'
      },
      afterRace: {
        title: 'Zotavení po závodě', text: 'Po závodě {distance} jede tělo na rezervu, i když se cítíš dobře. Proto jsou další dny lehčí.',
        quality: 'Do {date} bez rychlých tréninků.', until: 'Do {date} nižší objem.'
      },
      discard: { title: 'Zahodit rozpracovaný plán?', body: 'Odpovědi se neuloží.', confirm: 'Zahodit' }
    },
    en: {
      title: 'Create a plan',
      titleRegenerate: 'New plan',
      titleScreening: 'Health questions',
      eyebrow: 'Training plan',
      progress: 'Plan setup progress',
      stepOf: 'Step {n} of {total}',
      steps: { goal: 'Goal', running: 'Running', race: 'Race', health: 'Health', first: 'Start', summary: 'Plan' },
      goal: {
        title: 'What you are training for',
        lead: 'The plan is laid out in weeks from your goal and the days you can run.',
        distance: 'Goal', fitness: 'Get fitter', custom: 'Custom', customLabel: 'Custom distance in km',
        fitnessHint: 'Get fitter: a plan without a race, paces from your current fitness.',
        customHint: 'The plan prepares you for the nearest standard distance: {distance}.',
        raceDate: 'Race date', raceDateHint: 'The plan is laid out in weeks up to it. Without a date we suggest the usual plan length.',
        target: 'Target time', targetHint: 'Optional. Plan paces are not based on it; we only show how realistic it is.',
        days: 'When you can run'
      },
      running: {
        title: 'Your running',
        lead: 'Your answers set where the plan starts. They stay on this device (and encrypted in the backup, if you turn it on).',
        continuous: 'Can you run for 30 minutes without stopping?',
        continuousNo: 'The plan starts with run-walk sessions until you can run 30 minutes in one go. It follows the NHS Couch to 5K programme.',
        weeklyKm: 'How many km a week do you run now?',
        weeklyLog: { one: 'Prefilled from your log of the last {n} week.', other: 'Prefilled from your log of the last {n} weeks.' },
        declared: 'Entered {date}.',
        declaredOld: 'Last entered: {km} ({date}). That is over 30 days ago, please enter how it is now.',
        declaredUndated: 'Last entered: {km}. The date is unknown, please enter how it is now.',
        weeklyHint: 'The average of recent weeks. The plan sets its first week from it.',
        longest: 'Longest run in the last month',
        longestLog: 'Prefilled from your log.',
        longestHint: 'The first long run in the plan will be at most 10% longer.',
        hours: 'How much time a week can you run?',
        hoursOpt: { lt5: 'up to 5 h', '5to8': '5–8.5 h', gt8: 'over 8.5 h' },
        singles: 'More calmer fast sessions instead of one hard one',
        singlesHint: 'Two or three a week, with reps a little easier than the pace you could hold for about an hour. Only for 5–8.5 h a week.',
        injury: 'An injury in the last year that stopped you running?',
        injuryHint: 'After an injury we add a recovery week more often, every third week.'
      },
      race: {
        title: 'Recent race',
        lead: 'The most accurate start is a race or all-out test from the last 6 months.',
        row: '{distance} in {time}, {date}',
        effort: 'effort {effort}/10',
        question: 'Was it an all-out effort while in form?',
        none: 'We see no race or test in your log from the last 6 months.',
        using: 'The plan starts from: {race}.',
        notUsing: 'Without a race the plan starts with a test.',
        add: 'Add a race', addTitle: 'A race missing from your log',
        distance: 'Distance', time: 'Time', date: 'Date', course: 'Course', allOut: 'All-out and in form?',
        courseOpt: { fast: 'Fast', normal: 'Normal', hard: 'Hard', very: 'Very hard' },
        courseVery: 'A very hard course is not used for the estimate.',
        save: 'Save race', saved: 'The race is saved in your log.',
        noRace: 'No race', skip: 'Don’t use it for this plan', useAgain: 'Use the race',
        skipped: 'The race stays in your log, but this plan does not use it and starts with a test.',
        yes: 'Yes', no: 'Not really'
      },
      screening: {
        title: 'Health',
        intro: 'Before we build the plan, answer 7 short health questions. Your answers stay on this device (and encrypted in the backup, if you turn it on).',
        doctor: 'Talk to a doctor before any all-out effort. Until then the plan is based on effort, with no all-out test.',
        again: 'Go through the health questions again',
        expired: 'Your health answers are over a year old. Please go through them again.',
        cleared: 'Thanks. The plan can include all-out sessions.',
        firstMarathon: 'Before training for your first marathon we recommend a check-up with a doctor, especially if you have heart disease, chest pain or fainting during exercise, or a family history of sudden death before 50.',
        yes: 'Yes', no: 'No',
        q: {
          heart: 'Do you have a heart condition diagnosed by a doctor?',
          chestPain: 'Do you ever get chest pain, at rest or during exercise?',
          faintDizzy: 'In the last 12 months, have you fainted or had severe dizzy spells?',
          boneJoint: 'Do you have a bone, joint or back problem that gets worse with exercise?',
          doctorLimit: 'Has a doctor told you to limit physical activity or avoid hard exercise?',
          pregnancy: 'Are you pregnant, or have you given birth in the last 6 months?',
          recentIllness: 'Do you have a fever or another acute illness now, or are you still recovering from one (last 14 days)?'
        },
        saved: 'Your answers are saved.', savedYes: 'Your answers are saved. The plan now has no all-out efforts.',
        doctorTitle: 'See a doctor first', doctorPlan: 'Because of your health answers the plan has no all-out efforts. Talk to a doctor before any all-out effort.',
        doctorNoPlan: 'Talk to a doctor before any all-out effort.',
        missingTitle: 'Health questions', missing: 'For now the plan has no all-out efforts. Answer 7 questions about your health and the plan adjusts to them.', start: 'Answer the questions',
        disclaimer: 'VEYVO is not a medical device and does not replace a doctor. The plan is general guidance.',
        regenerate: 'Recalculate the plan'
      },
      first: {
        title: 'First session',
        lead: 'The plan is built on your current fitness, not on your goal. That is why it starts with a short test.',
        kind: 'Test type',
        timeTrial: '5 km time trial', talkTest: '20 min conversation test',
        timeTrialHow: 'Warm up for 15 min, run 5 km all-out, cool down.',
        talkTestHow: '20 min at a pace where you can still talk; walking is fine.',
        timeTrialWhy: 'Your result sets the paces. You confirm them and the plan starts.',
        talkTestWhy: 'The test sets your effort levels. The plan starts as soon as you log it.',
        notNeeded: 'No test needed. The plan starts from: {race}.', accepted: 'No test needed. The plan starts from the paces you have already confirmed.',
        afterBreak: 'The test comes later, it is planned for {date}. Until then the plan is easy running.',
        noRoom: 'The race is too close to fit a test before it, so the plan goes by feel.',
        volume: 'You do not run enough yet for a 5 km all-out test, so the plan starts with a calm one.',
        beginner: 'A calm test is enough to start. The plan asks for no paces or times.',
        date: 'When you will run the test',
        dateHint: 'We skip the two days after a hard run and the days just before a race.',
        runDay: 'running day', restDay: 'rest day', blocked: 'after a hard run', blockedRace: 'just before the race',
        pick: '{date}, {flags}'
      },
      summary: {
        title: 'Summary',
        lead: 'This is how the plan will look. You can change it at any time.',
        weeksUnit: { one: 'week', other: 'weeks' },
        range: '{from} – {to}',
        perWeekUnit: { one: 'session a week', other: 'sessions a week' },
        phases: 'Plan phases',
        firstWeeks: 'The first two weeks',
        testWeek: 'Before the plan starts',
        week: 'Week {n}',
        noSessions: 'No sessions',
        notes: 'Good to know',
        changeDate: 'Change the date', moveTo: 'Move the race to {date}', changeDays: 'Change running days', changeTest: 'Choose another test day',
        goalOpt: { '5k': 'A 5 km plan', '10k': 'A 10 km plan', half: 'A half marathon plan', marathon: 'A marathon plan', fitness: 'A Get fitter plan without a race' },
        doctorCleared: 'A doctor approved running', fixBirthYear: 'Correct the birth year',
        fix: 'What you can change',
        prediction: 'Estimate for today',
        predictionNone: 'We show a time estimate after your first all-out test.', predictionEffort: 'No time estimate yet: the plan goes by feel.',
        predictionDoctor: 'After a "yes" we show no time prediction. Talk to a doctor first.',
        predictionBeginner: 'No time estimate yet: the plan goes by feel.',
        likely: 'likely', possible: 'possible range',
        realism: { realistic: 'The goal is realistic', ambitious: 'The goal is ambitious', unrealistic: 'The goal is not realistic for this block' },
        paces: 'Paces',
        replaces: 'Your current plan is moved to the history and replaced by the new one.',
        beginner: 'We recommend an effort-based plan.',
        beginnerText: 'The test showed that an effort-based start without target paces suits you better. We adjusted the plan.',
        create: 'Create plan',
        created: 'Your plan is ready.'
      },
      error: {
        'planner-unavailable': 'The plan generator is not available right now. Please try again after updating the app.',
        'planner-failed': 'The plan could not be built. Try changing your answers.',
        ageMin: 'Plans are for runners aged {min} or over. Check the birth year in Settings.',
        minDays: 'This goal needs at least {need} running days a week. Add a day or choose another goal.',
        doctorFirst: 'Because of your health answers we make no half or marathon plan until a doctor clears you. Until then we offer a shorter goal.',
        levelRequired: 'Choose Yes or No.',
        weeklyKmRequired: 'Enter how many km a week you run (0 is fine).',
        hoursRequired: 'Choose how much time you have each week.',
        injuryRequired: 'Choose Yes or No.',
        screeningUnanswered: 'Please answer all 7 questions.',
        testDateRequired: 'Choose a test day.',
        raceDateFar: 'The race date is more than 60 weeks away. A plan can have at most 60 weeks.',
        raceDateSoon: 'A plan does not fit before this date: it needs at least two weeks from next Monday. Choose a later date or leave it empty.',
        'target-implausible': 'That would be faster than the world record. Check the distance and the time; write hours as 1:45:00.',
        'test-date-invalid': 'A test cannot be planned on the chosen day. Choose another day.',
        'test-date-blocked': 'The chosen day is too soon after a hard run. Choose another test day.',
        'planner-missing': 'The plan generator is not available right now. Please try again after updating the app.',
        targetFormat: 'Enter the time as 21:02 or 1:45:00.',
        timeRequired: 'Enter the race time.',
        dateRequired: 'Enter the race date.',
        dateFuture: 'A race cannot be in the future.',
        tooOld: 'A race older than 6 months is not used for the estimate.'
      },
      health: {
        until: 'Until {date} the plan stays this careful.',
        stop: { title: 'Stop: do not run with this pain', text: 'The pain keeps coming back and the plan has no sessions because of it. See a doctor or a physiotherapist.' },
        pain: { title: 'Pain: no running for now', text: 'Sessions come back once the pain is gone. If a few days of rest do not help, see a doctor or a physiotherapist.' },
        painReturn: { title: 'Coming back from pain', text: 'Only short easy runs for now. Stop when the pain comes back.' },
        ill: { title: 'Ill: rest today', text: 'Do not run with a fever or an illness. The plan adapts.' },
        illReturn: { title: 'Coming back from illness', text: 'Only easy runs for now, no fast or long sessions.' },
        doctor: { title: 'See a doctor first', text: 'Because of your health answers the plan is lighter and has no fast sessions until a doctor clears you.' },
        other: { title: 'Health', text: 'The plan is lighter now because of your health.' },
        painClear: 'The pain is gone', painClearTitle: 'Does nothing hurt any more?', painClearBody: 'Confirm only when you walk and jog with no pain at all. The plan starts with short easy runs.',
        doctorClear: 'A doctor approved running', doctorClearTitle: 'Did a doctor approve running?', doctorClearBody: 'Confirm only when the doctor knows your answers and agrees with running. All-out efforts stay off while any answer is "yes".'
      },
      testRun: {
        title: 'Was it the test?',
        text: 'On {date} you logged a run of {distance} in {time}. The plan for that day was: {test}.',
        longer: 'The recording is longer than 5 km, so we ask for the time of the 5 km alone.',
        short: 'This run is too short for the 5 km test. If the test did not work out, confirm it was not the one.',
        yes: 'Yes, it was the all-out test', no: 'No, another run',
        missedTitle: 'Did the test happen?',
        missedText: 'The plan had a test on {date}, but there is no run from that day yet. If you ran it, log it, or wait until the run is loaded from Strava or Apple Health. We do not plan a new test yet.',
        missedLog: 'Yes, log the test', missedNo: 'No, it did not',
        attempted: 'No paces from the test yet', open: 'Open the logged run',
        time: 'Time of the 5 km alone', save: 'Save the test',
        timeText: 'The run is {distance} in {time}. We split it into the 5 km test and the rest as an easy run; no kilometre is lost.'
      },
      afterRace: {
        title: 'Recovery after the race', text: 'After a {distance} race your body runs on reserves, even if you feel fine. That is why the next days are lighter.',
        quality: 'Until {date}: no fast sessions.', until: 'Until {date}: lower volume.'
      },
      discard: { title: 'Discard this plan setup?', body: 'Your answers will not be saved.', confirm: 'Discard' }
    }
  };
  if (I18n) I18n.register('planSetup', MESSAGES);

  if (typeof module !== 'undefined' && module.exports) module.exports = Object.assign({ MESSAGES }, model);
  const UI = root.VeyvoUI;
  if (UI) UI.planSetup = Object.assign({ MESSAGES }, model);
  const app = UI && UI.app;
  if (!app || !root.document) return; // Node tests: model + texts only

  // ================================================================ 2. dialog

  const Store = root.VeyvoStore;
  const dom = UI.dom, h = dom.h, fmt = UI.fmt, icons = UI.icons, motion = UI.motion, charts = UI.charts;
  const NB = fmt.NB;
  const t = (key, params) => app.t('planSetup.' + key, params);
  const icon = (name, size) => icons.get(name, size ? { size } : undefined);

  let current = null;

  function errText(err) {
    const code = err && typeof err === 'object' ? err.code : err;
    const params = err && typeof err === 'object' ? err.params : undefined;
    const shown = params ? displayParams(params) : {};
    if (I18n.has('planSetup.error.' + code)) return t('error.' + code, shown);
    if (I18n.has('planner.error.' + code)) return fmt.typo(app.t('planner.error.' + code, shown));
    if (I18n.has('settings.profile.error.' + code)) return app.t('settings.profile.error.' + code);
    if (I18n.has('store.error.' + code)) return app.t('store.error.' + code);
    return t('error.planner-failed');
  }
  function fieldError(code) { return code ? h('p.field-error', { role: 'alert' }, icon('warning'), h('span', errText(code))) : null; }
  function yesNo(key, value, onChange, labels, name) {
    return app.components.create('segmented', {
      key, label: name || null, value: value === true ? 'yes' : value === false ? 'no' : null,
      options: [{ value: 'yes', label: labels ? labels[0] : t('screening.yes') }, { value: 'no', label: labels ? labels[1] : t('screening.no') }],
      onChange: v => onChange(v === 'yes')
    });
  }
  function block(label, control, opts) {
    const o = opts || {};
    const id = dom.uid('ps-q');
    return h('div.ps-q', { class: o.cls, role: 'group', 'aria-labelledby': id },
      h('p.ps-q-label', { id }, label),
      control,
      o.hint ? h('p.field-hint', o.hint) : null,
      fieldError(o.error));
  }
  function focusKey(key) {
    if (!current) return;
    const el = current.root.querySelector('[data-key="' + CSS.escape(key) + '"]');
    if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
  }
  function distLabel(meters) { return fmt.kmUnit(meters / 1000, { trim: true }); }
  function goalDistanceName(key) { return distLabel(GOAL_METERS[key]); }
  function sessionName(x) {
    if (x.name) return fmt.typo(x.name);
    if (x.nameKey && I18n.has(x.nameKey)) return fmt.typo(app.t(x.nameKey, x.params || {}));
    if (I18n.has('plan.session.' + x.type)) return app.t('plan.session.' + x.type);
    return x.type;
  }
  function phaseName(phase) {
    if (I18n.has('planner.phase.' + phase)) return app.t('planner.phase.' + phase);
    if (I18n.has('plan.phase.' + phase)) return app.t('plan.phase.' + phase);
    return phase;
  }
  function raceText(row) {
    return t('race.row', { distance: distLabel(row.meters), time: fmt.duration(row.run.movingSeconds), date: fmt.date(row.run.date, 'dayMonth') });
  }

  // ---------------------------------------------------------------- steps

  function progress(st) {
    const steps = st.steps;
    return h('ol.ps-progress', { 'aria-label': t('progress'), style: { '--n': String(steps.length) } }, steps.map((k, i) => h('li', {
      class: ['ps-seg', i < st.index ? 'is-done' : null, i === st.index ? 'is-current' : null],
      'aria-current': i === st.index ? 'step' : null
    },
    h('span.ps-seg-bar', { 'aria-hidden': 'true' }, h('span.ps-seg-fill', { style: { '--f': i < st.index ? 1 : i === st.index ? (st.grow ? 0 : 1) : 0 } })),
    h('span.ps-seg-label', h('span.ps-seg-n.num', String(i + 1)), h('span.ps-seg-t', t('steps.' + k))))));
  }

  function goalStep(st) {
    const d = st.draft, e = st.errors;
    const presets = [
      { value: '5', label: fmt.kmUnit(5, { trim: true }) }, { value: '10', label: fmt.kmUnit(10, { trim: true }) },
      { value: '21.1', label: fmt.kmUnit(21.1) }, { value: '42.2', label: fmt.kmUnit(42.2) },
      { value: 'fitness', label: t('goal.fitness') }, { value: 'custom', label: t('goal.custom') }
    ];
    const dist = app.components.create('segmented', {
      label: t('goal.distance'), key: 'ps-dist', value: d.preset, options: presets,
      onChange: v => {
        if (v !== d.preset) { d.target = ''; delete e.target; } // a goal time belongs to its distance
        d.preset = v; delete e.distance; touch(); render(); if (v === 'custom') focusKey('ps-km');
      }
    });
    const g = goalOfDraft(d);
    const km = d.preset === 'custom' ? h('div.affix.ps-km',
      h('input.input.input-num', {
        type: 'text', inputmode: 'decimal', value: d.customKm, autocomplete: 'off', 'aria-label': t('goal.customLabel'),
        'aria-invalid': e.distance ? 'true' : null, dataset: { key: 'ps-km' },
        onInput: ev => { d.customKm = ev.target.value; touch(); liveGoal(); }
      }), h('span.affix-suffix', app.t('common.unit.km'))) : null;
    st.goalHint = h('p.field-hint.ps-goal-hint', { 'aria-live': 'polite' });
    const out = [
      h('div.field', h('span.field-label', t('goal.distance')), h('div.ps-dist-row', dist, km), fieldError(e.distance), st.goalHint)
    ];
    if (d.preset !== 'fitness') {
      const range = raceDateRange(app.today());
      const date = h('input.input.ps-date', {
        type: 'date', value: d.raceDate || '', min: range.min, max: range.max,
        dataset: { key: 'ps-race-date' }, onChange: ev => { d.raceDate = ev.target.value; delete e.raceDate; touch(); }
      });
      const target = h('input.input.input-num.ps-target', {
        type: 'text', inputmode: 'decimal', value: d.target, autocomplete: 'off', spellcheck: 'false',
        placeholder: g.key === 'half' ? '1:59:00' : g.key === 'marathon' ? '4:15:00' : g.key === '10k' ? '49:00' : '24:00',
        dataset: { key: 'ps-target' }, onInput: ev => { d.target = ev.target.value; delete e.target; touch(); }
      });
      out.push(h('div.ps-row2',
        app.components.create('field', { label: t('goal.raceDate'), control: date, hint: t('goal.raceDateHint'), error: e.raceDate ? errText(e.raceDate) : null, optional: true }),
        app.components.create('field', { label: t('goal.target'), control: target, hint: t('goal.targetHint'), error: e.target ? errText(e.target) : null, optional: true })));
    }
    out.push(block(t('goal.days'), app.components.create('dayToggles', { label: t('goal.days'), key: 'ps-days', value: d.days, onChange: days => { d.days = days; touch(); } }), { error: e.days }));
    return out;
  }
  function liveGoal() {
    const st = current;
    if (!st || !st.goalHint) return;
    const d = st.draft, g = goalOfDraft(d);
    let text = '';
    if (d.preset === 'fitness') text = t('goal.fitnessHint');
    else if (g.snapped) text = t('goal.customHint', { distance: goalDistanceName(g.key) });
    st.goalHint.textContent = text;
    st.goalHint.hidden = !text;
  }

  /** "Zadáno 12. 11." next to a declared value; for one older than 30 days what it was, when, and that it is asked again. */
  function declaredHint(source, at, old, value, hint) {
    if (source === 'intake' && isKey(at)) return t('running.declared', { date: fmt.date(at, 'dayMonthYear') }) + ' ' + t('running.' + hint);
    if (old && !isNum(value)) {
      const km = fmt.kmUnit(old.km, { trim: true });
      return isKey(old.at) ? t('running.declaredOld', { km, date: fmt.date(old.at, 'dayMonthYear') }) : t('running.declaredUndated', { km });
    }
    return t('running.' + hint);
  }

  function runningStep(st) {
    const d = st.draft, e = st.errors;
    const out = [
      block(t('running.continuous'), yesNo('ps-level', d.level === 'runner' ? true : d.level === 'beginner' ? false : null,
        v => { d.level = v ? 'runner' : 'beginner'; delete e.level; touch(); render(); }, null, t('running.continuous')),
      { error: e.level, hint: d.level === 'beginner' ? t('running.continuousNo') : null })
    ];
    const weekly = app.components.create('stepper', {
      value: d.weeklyKm, min: 0, max: 150, step: 1, unit: app.t('common.unit.km'), label: t('running.weeklyKm'), key: 'ps-weekly', start: 10,
      onChange: v => { d.weeklyKm = v; d.weeklySource = null; delete e.weeklyKm; touch(); }
    });
    out.push(app.components.create('field', {
      label: t('running.weeklyKm'), control: weekly, error: e.weeklyKm ? errText(e.weeklyKm) : null,
      hint: d.weeklySource === 'log' ? t('running.weeklyLog', { n: d.weeksUsed }) : declaredHint(d.weeklySource, d.weeklyAt, d.weeklyOld, d.weeklyKm, 'weeklyHint')
    }));
    const longest = app.components.create('stepper', {
      value: d.longestKm, min: 0, max: 60, step: 0.5, decimals: 1, unit: app.t('common.unit.km'), label: t('running.longest'), key: 'ps-longest', start: 5,
      onChange: v => { d.longestKm = v; d.longestSource = null; touch(); }
    });
    out.push(app.components.create('field', { label: t('running.longest'), control: longest, hint: d.longestSource === 'log' ? t('running.longestLog') + ' ' + t('running.longestHint') : declaredHint(d.longestSource, d.longestAt, d.longestOld, d.longestKm, 'longestHint') }));
    out.push(block(t('running.hours'), app.components.create('segmented', {
      key: 'ps-hours', value: d.weeklyHours, label: t('running.hours'),
      options: HOURS.map(v => ({ value: v, label: t('running.hoursOpt.' + v) })),
      onChange: v => { d.weeklyHours = v; delete e.weeklyHours; touch(); render(); }
    }), { error: e.weeklyHours }));
    if (d.weeklyHours === '5to8' && d.level !== 'beginner') {
      const sw = app.components.create('switch', { checked: d.singles, label: t('running.singles'), key: 'ps-singles', onChange: v => { d.singles = v; touch(); } });
      out.push(h('div.ps-q', sw, h('p.field-hint', t('running.singlesHint'))));
    }
    out.push(block(t('running.injury'), yesNo('ps-injury', d.injury, v => { d.injury = v; delete e.injury; touch(); render(); }, null, t('running.injury')),
      { error: e.injury, hint: d.injury === true ? t('running.injuryHint') : null }));
    return out;
  }

  function raceStep(st) {
    const d = st.draft;
    const state = app.state();
    const rows = candidateRows(Runs.countedRuns(state.runHistory), { today: app.today(), confirm: d.confirm });
    const anchor = anchorOf(d, Runs.countedRuns(state.runHistory), app.today());
    const would = anchor || anchorOf(Object.assign({}, d, { noRace: false }), Runs.countedRuns(state.runHistory), app.today());
    const list = rows.length ? h('ul.ps-races', rows.map(row => {
      const r = row.run;
      const meta = [fmt.typo(raceText(row))];
      if (r.effort != null) meta.push(t('race.effort', { effort: r.effort }));
      return h('li.ps-race', { class: [anchor && anchor.run.id === r.id ? 'is-anchor' : null], dataset: { key: 'ps-race:' + r.id } },
        h('div.ps-race-main',
          app.components.create('typeTag', { type: r.type }),
          h('span.ps-race-t', meta.join(', '))),
        h('div.ps-race-q',
          h('span.ps-race-ql', t('race.question')),
          yesNo('ps-race-ok:' + r.id, row.answer === null && row.kind === 'counted' ? null : row.answer,
            v => { d.confirm[r.id] = v; d.noRace = false; touch(); render(); }, [t('race.yes'), t('race.no')], t('race.question') + ' ' + fmt.typo(raceText(row)))));
    })) : h('p.ps-muted', t('race.none'));
    const status = h('p.ps-race-status', { 'aria-live': 'polite' },
      anchor ? [icon('check-circle', 16), h('span', t('race.using', { race: fmt.typo(raceText(anchor)) }))] : [icon('info', 16), h('span', t(d.noRace && would ? 'race.skipped' : 'race.notUsing'))]);
    const addBtn = h('button.btn.btn-secondary.btn-sm', { type: 'button', 'aria-expanded': st.addOpen ? 'true' : 'false', dataset: { key: 'ps-race-add' }, onClick: () => { st.addOpen = !st.addOpen; render(); if (st.addOpen) focusKey('ps-add-time'); } },
      icon('plus', 16), t('race.add'));
    // "Nemám závod" only keeps the races out of this plan; no run is changed
    const noBtn = h('button.btn.btn-ghost.btn-sm', { type: 'button', dataset: { key: 'ps-race-none' }, onClick: () => {
      d.noRace = !(d.noRace && would);
      touch();
      if (d.noRace) next(); else render();
    } }, t(!would ? 'race.noRace' : d.noRace ? 'race.useAgain' : 'race.skip'));
    return [list, status, h('div.btn-row.ps-race-actions', addBtn, noBtn), st.addOpen ? addRaceForm(st) : null];
  }

  function addRaceForm(st) {
    const f = st.add;
    const e = st.addErrors;
    const distance = app.components.create('segmented', {
      key: 'ps-add-dist', value: String(f.distance), label: t('race.distance'),
      options: RACE_DISTANCES.map(km => ({ value: String(km), label: fmt.kmUnit(km, { trim: km % 1 === 0 }) })),
      onChange: v => { f.distance = Number(v); }
    });
    const time = h('input.input.input-num', { type: 'text', inputmode: 'decimal', value: f.time, placeholder: '24:30', autocomplete: 'off', dataset: { key: 'ps-add-time' }, onInput: ev => { f.time = ev.target.value; } });
    const date = h('input.input', { type: 'date', value: f.date, max: app.today(), min: Runs.addDays(app.today(), -ANCHOR_DAYS), dataset: { key: 'ps-add-date' }, onChange: ev => { f.date = ev.target.value; } });
    const course = app.components.create('segmented', {
      key: 'ps-add-course', value: f.course, label: t('race.course'),
      options: COURSES.map(c => ({ value: c, label: t('race.courseOpt.' + c) })),
      onChange: v => { f.course = v; render(); }
    });
    const save = h('button.btn.btn-primary.btn-sm', { type: 'button', dataset: { key: 'ps-add-save' }, onClick: saveRace }, icon('check', 16), t('race.save'));
    return h('div.ps-add', { role: 'group', 'aria-label': t('race.addTitle') },
      h('p.ps-add-title', t('race.addTitle')),
      block(t('race.distance'), distance),
      h('div.ps-row2',
        app.components.create('field', { label: t('race.time'), control: time, error: e.time ? errText(e.time) : null }),
        app.components.create('field', { label: t('race.date'), control: date, error: e.date ? errText(e.date) : null })),
      block(t('race.course'), course, { hint: f.course === 'very' ? t('race.courseVery') : null }),
      block(t('race.allOut'), yesNo('ps-add-allout', f.allOut, v => { f.allOut = v; }, [t('race.yes'), t('race.no')], t('race.allOut'))),
      fieldError(e.store),
      h('div.btn-row', save));
  }

  function saveRace() {
    const st = current;
    if (!st) return;
    const f = st.add;
    const today = app.today();
    const e = st.addErrors = {};
    const seconds = parseTime(f.time);
    if (seconds === undefined) e.time = 'timeRequired';
    else if (seconds === null || seconds < 600) e.time = 'targetFormat';
    if (!isKey(f.date)) e.date = 'dateRequired';
    else if (f.date > today) e.date = 'dateFuture';
    else if (Runs.daysBetween(f.date, today) > ANCHOR_DAYS) e.date = 'tooOld';
    if (Object.keys(e).length) { render(); focusKey(e.time ? 'ps-add-time' : 'ps-add-date'); return; }
    const input = { date: f.date, type: 'race', distance: f.distance, movingSeconds: seconds, effort: f.allOut === false ? 8 : 10, note: '', course: f.course, allOut: f.allOut !== false };
    let added = null;
    const r = app.update(s => {
      const res = Store.addRun(s, input, { today });
      if (res && res.ok) added = res.run;
      return res;
    }, { reason: 'plan-setup-race', toast: t('race.saved'), render: 'shell' });
    if (!r.ok) { e.store = (r.errors && r.errors[0]) || 'input-invalid'; render(); return; }
    st.addOpen = false;
    st.add = blankRace(today);
    if (added && added.id) st.draft.confirm[added.id] = input.allOut;
    st.draft.noRace = false;
    touch();
    render();
    if (added) focusKey('ps-race-ok:' + added.id + ':' + (input.allOut ? 'yes' : 'no'));
  }
  function blankRace(today) { return { distance: 5, time: '', date: Runs.addDays(today, -1), course: 'normal', allOut: true }; }

  function healthStep(st) {
    const d = st.draft, e = st.errors;
    const s = app.state();
    const stored = screeningStatus(s.training && s.training.safety, app.today());
    const out = [];
    if (stored.status === 'expired') out.push(app.components.create('callout', { kind: 'warn', icon: 'info', text: t('screening.expired') }));
    out.push(h('p.ps-lead2', t('screening.intro')));
    out.push(h('ol.ps-screen', SCREENING_IDS.map((id, i) => h('li.ps-screen-q', { class: d.screening[i] === true ? 'is-yes' : null },
      h('span.ps-screen-n.num', { 'aria-hidden': 'true' }, String(i + 1)),
      h('p.ps-screen-t', { id: 'ps-q-' + id }, t('screening.q.' + id)),
      (() => { const c = yesNo('ps-scr:' + id, d.screening[i], v => { d.screening[i] = v; delete e.screening; touch(); render(); }, null, t('screening.q.' + id)); return c; })()))));
    out.push(fieldError(e.screening));
    const verdict = screeningOf(d);
    const live = h('div.ps-screen-verdict', { 'aria-live': 'polite' });
    if (verdict === 'notCleared') live.append(app.components.create('callout', { kind: 'danger', text: t('screening.doctor') }));
    else if (verdict === 'cleared' && st.reason !== 'screening') live.append(h('p.ps-ok', icon('check-circle', 16), h('span', t('screening.cleared'))));
    out.push(live);
    if (firstMarathon(d, s.runHistory)) out.push(app.components.create('callout', { kind: 'info', icon: 'info', text: t('screening.firstMarathon') }));
    out.push(disclaimer());
    return out;
  }

  /** "Not a medical device", next to the health questions and the summary (both stores require it). */
  function disclaimer() { return h('p.ps-disclaimer', icon('info', 14), h('span', t('screening.disclaimer'))); }

  function firstStep(st) {
    const d = st.draft, e = st.errors;
    const tc = st.test = firstTest(d, ctxOf(st));
    const s = app.state();
    const pick = tc.kind ? testDays(app.today(), { days: d.days, runs: Runs.countedRuns(s.runHistory), raceDate: tc.raceDate, kind: tc.kind, own: tc.own, planStart: tc.planStart,
      accepts: tc.kind === 'timeTrial' ? date => app.plan.createState(s, planInput(Object.assign({}, d, { testDate: date }), ctxOf(st)), app.today()).ok : null }) : null;
    if (tc.kind && !tc.fixedDate && !pick.preferred && isKey(tc.own)) tc.fixedDate = tc.own; // every day is next to a hard run: the planner's pick
    if (tc.kind && !tc.fixedDate && !pick.preferred) Object.assign(tc, { kind: null, options: [], reason: 'noRoom' });
    if (!tc.kind) {
      d.testDate = null;
      const text = tc.reason === 'anchor' && tc.anchor ? t('first.notNeeded', { race: fmt.typo(raceText(tc.anchor)) }) : t(tc.reason === 'accepted' ? 'first.accepted' : 'first.noRoom');
      return [h('div.ps-test.ps-test-none', icon(tc.reason === 'noRoom' ? 'info' : 'check-circle'), h('p', text))];
    }
    const out = [];
    if (tc.reason === 'screening' || screeningNow(st) === 'notCleared') out.push(app.components.create('callout', { kind: 'danger', text: t('screening.doctor') }));
    if (tc.reason === 'volume' || tc.reason === 'beginner') out.push(h('p.ps-lead2', t('first.' + tc.reason)));
    if (tc.options.length > 1) {
      out.push(block(t('first.kind'), app.components.create('segmented', {
        key: 'ps-test-kind', value: tc.kind, label: t('first.kind'),
        options: tc.options.map(k => ({ value: k, label: t('first.' + k) })),
        onChange: v => { d.testKind = v; touch(); render(); }
      })));
    }
    out.push(h('div.ps-test', { class: 'ps-test-' + tc.kind },
      h('p.ps-test-name', icon(tc.kind === 'timeTrial' ? 'timer' : 'clock', 18), h('span', t('first.' + tc.kind))),
      h('p.ps-test-how', t('first.' + tc.kind + 'How')),
      h('p.ps-test-why', t('first.' + tc.kind + 'Why'))));
    if (tc.fixedDate) {
      d.testDate = null;
      out.push(h('p.ps-test-fixed', icon('calendar', 16), h('span', t('first.afterBreak', { date: fmt.date(tc.fixedDate, 'long') }))));
      return out;
    }
    if (!isKey(d.testDate) || !pick.days.some(x => x.date === d.testDate && !x.blocked)) d.testDate = pick.preferred;
    const lead = pick.days[0].weekday;
    const buttons = pick.days.map((x, i) => {
      const flags = [t(x.isRunDay ? 'first.runDay' : 'first.restDay')];
      if (x.blocked) flags.push(t(x.race ? 'first.blockedRace' : 'first.blocked'));
      return h('button.ps-day', {
        type: 'button', role: 'radio', 'aria-checked': x.date === d.testDate ? 'true' : 'false', tabindex: x.date === d.testDate ? '0' : '-1',
        disabled: x.blocked, class: [x.isRunDay && 'is-run', x.blocked && 'is-blocked'], style: i === 0 ? { gridColumnStart: String(lead + 1) } : null,
        'aria-label': t('first.pick', { date: fmt.date(x.date, 'long'), flags: flags.join(', ') }), dataset: { key: 'ps-test-day:' + x.date },
        onClick: () => { d.testDate = x.date; delete e.testDate; touch(); render(); focusKey('ps-test-day:' + x.date); }
      }, h('span.ps-day-n.num', fmt.date(x.date, 'dayMonth').split(NB)[0]), h('span.ps-day-mark', { 'aria-hidden': 'true' }));
    });
    const grid = h('div.ps-days', { role: 'radiogroup', 'aria-label': t('first.date') },
      [0, 1, 2, 3, 4, 5, 6].map(i => h('span.ps-days-wd', { 'aria-hidden': 'true' }, I18n.t('common.weekdayMin.' + i))), buttons);
    grid.addEventListener('keydown', ev => {
      const map = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 };
      if (map[ev.key] === undefined) return;
      ev.preventDefault();
      let i = pick.days.findIndex(x => x.date === d.testDate);
      for (let step = 0; step < 14; step++) {
        i = Math.max(0, Math.min(pick.days.length - 1, i + map[ev.key]));
        if (!pick.days[i].blocked) break;
      }
      if (pick.days[i].blocked) return;
      d.testDate = pick.days[i].date; touch(); render(); focusKey('ps-test-day:' + d.testDate);
    });
    out.push(block(t('first.date'), grid, { hint: t('first.dateHint') + (isKey(d.testDate) ? ' ' + fmt.date(d.testDate, 'long', { capitalize: true }) + '.' : ''), error: e.testDate }));
    return out;
  }

  function predictionNode(p, goalSeconds) {
    if (charts && typeof charts.predictionBand === 'function') {
      try {
        const host = h('div.ps-band');
        host.append(charts.predictionBand(p, { goalSeconds: goalSeconds || null, width: app.isPhone() ? 360 : 460, projection: false }));
        return host;
      } catch (err) { console.error('predictionBand', err); }
    }
    return null;
  }

  function summaryStep(st) {
    const d = st.draft;
    const ctx = ctxOf(st);
    const key = draftKey(d) + st.steps.join();
    if (!st.summary || st.summaryKey !== key) { st.summary = summary(d, Object.assign({ locale: I18n.getLocale() }, ctx)); st.summaryKey = key; }
    const sm = st.summary;
    const out = [];
    if (st.reason === 'beginnerSwitch') out.push(app.components.create('callout', { kind: 'accent', icon: 'info', title: t('summary.beginner'), text: t('summary.beginnerText') }));
    if (!sm.ok) {
      out.push(h('div.callout.callout-danger.ps-err', { role: 'alert' }, icon('warning'), h('div', (sm.errors || []).map(errText).join(' '))));
      const fixes = fixButtons(st, sm.errors);
      if (fixes.length) out.push(h('div.ps-fix', h('p.ps-sum-t', t('summary.fix')), h('div.btn-row.ps-fix-row', fixes)));
      out.push(disclaimer());
      return out;
    }
    const plan = sm.plan;
    const g = goalOfDraft(d);
    if (sm.doctor) out.push(app.components.create('callout', { kind: 'danger', text: t('screening.doctor') }));
    // headline: weeks, dates, sessions per week
    out.push(h('div.ps-sum-head',
      h('div.ps-sum-stat', h('span.ps-sum-v.num', String(sm.weeks)), h('span.ps-sum-l', t('summary.weeksUnit', { n: sm.weeks }))),
      h('div.ps-sum-stat', h('span.ps-sum-v.num', String(sm.perWeek)), h('span.ps-sum-l', t('summary.perWeekUnit', { n: sm.perWeek }))),
      h('p.ps-sum-range.num', t('summary.range', { from: fmt.date(sm.startDate, 'dayMonthYear'), to: fmt.date(sm.endDate, 'dayMonthYear') }))));
    // phase lane
    out.push(h('div.ps-sum-block', h('p.ps-sum-t', t('summary.phases')), phaseLaneNode(plan.weeks, -1)));
    // what the planner wants to say about this plan (one line each)
    const notes = [];
    (sm.warnings || []).forEach(w => {
      const code = w && typeof w === 'object' ? w.code : w;
      if (!code || !I18n.has('planner.warning.' + code) || code === 'screeningNotCleared' && sm.doctor) return;
      const text = app.t('planner.warning.' + code, displayParams(w.params));
      if (notes.indexOf(text) < 0) notes.push(text);
    });
    if (notes.length) out.push(h('div.ps-sum-block', h('p.ps-sum-t', t('summary.notes')), h('ul.ps-notes', notes.map(n => h('li', icon('info', 15), h('span', fmt.typo(n)))))));
    // first two weeks
    if (sm.firstWeeks.length) {
      out.push(h('div.ps-sum-block', h('p.ps-sum-t', t('summary.firstWeeks')),
        h('div.ps-weeks', sm.firstWeeks.map(w => h('div.ps-week',
          h('p.ps-week-h', w.index < 0 ? t('summary.testWeek') : t('summary.week', { n: w.index + 1 }), w.index >= 0 ? h('span.ps-week-ph', phaseName(w.phase)) : null),
          w.sessions.length ? h('ul.ps-week-list', w.sessions.map(x => h('li', { class: x.key ? 'is-key' : null },
            h('span.ps-week-d.num', fmt.date(x.date, 'short')),
            h('span.ps-week-n', sessionName(x))))) : h('p.ps-muted', t('summary.noSessions')))))));
    }
    // prediction
    const p = sm.prediction;
    const pred = h('div.ps-sum-block.ps-pred', h('p.ps-sum-t', t('summary.prediction')));
    if (sm.doctor) pred.append(h('p.ps-muted', t('summary.predictionDoctor')));
    else if (sm.status === 'beginner') pred.append(h('p.ps-muted', t('summary.predictionBeginner')));
    else if (!p) pred.append(h('p.ps-muted', t(sm.test && sm.test.kind === 'timeTrial' ? 'summary.predictionNone' : 'summary.predictionEffort')));
    else {
      pred.append(
        h('p.ps-pred-main', h('span.ps-pred-v.num', fmt.duration(p.seconds)), sm.realism ? h('span', { class: 'chip chip-sm ' + ({ realistic: 'chip-good', ambitious: 'chip-warn', unrealistic: 'chip-danger' }[sm.realism] || '') }, t('summary.realism.' + sm.realism)) : null),
        h('p.ps-pred-r', h('span', t('summary.likely') + ' '), h('b.num', fmt.duration(p.p50[0]) + '–' + fmt.duration(p.p50[1])),
          h('span', ' · ' + t('summary.possible') + ' '), h('b.num', fmt.duration(p.p80[0]) + '–' + fmt.duration(p.p80[1]))),
        predictionNode(p, g.targetSeconds));
    }
    out.push(pred);
    if (sm.zones && UI.planModel && typeof UI.planModel.paceRows === 'function') {
      const rows = UI.planModel.paceRows(sm.zones).slice(0, 4);
      out.push(h('div.ps-sum-block', h('p.ps-sum-t', t('summary.paces')),
        h('dl.ps-paces', rows.map(r => [h('dt', app.t('plan.paces.' + r.key)), h('dd.num', r.slow ? fmt.pace(r.fast) + '–' + fmt.pace(r.slow) + NB + '/km' : fmt.paceUnit(r.fast))]))));
    }
    if (app.state().training && app.state().training.plan && app.state().training.plan.status === 'active') out.push(h('p.ps-muted.ps-replace', t('summary.replaces')));
    out.push(disclaimer());
    return out;
  }

  /** {code, params} parameters for display: dates and distances formatted, decimals with the locale's comma. */
  function displayParams(params) {
    const out = Object.assign({}, params || {});
    Object.keys(out).forEach(k => {
      if (isKey(out[k])) out[k] = fmt.date(out[k], 'dayMonthYear');
      else if (k === 'distance' && isNum(out[k])) out[k] = distLabel(out[k] > 200 ? out[k] : out[k] * 1000);
      else if (isNum(out[k]) && !Number.isInteger(out[k])) out[k] = fmt.number(out[k], { maxDecimals: 1 });
    });
    return out;
  }

  /** "Změnit datum", an earliest safe date, shorter goals, Kondice: what makes a refused plan possible. */
  function fixButtons(st, errors) {
    const fx = fixesFor(errors);
    const btn = (key, label, run, cls) => h('button', { type: 'button', class: ['btn', cls || 'btn-secondary', 'btn-sm'], dataset: { key: 'ps-fix-' + key }, onClick: run }, h('span', label));
    const use = fix => () => { st.draft = applyFix(st.draft, fix); st.goal = true; st.dirty = true; resetSummary(st); go(stepsNow(st).length - 1); };
    const out = [];
    fx.dates.forEach(date => out.push(btn('move:' + date, t('summary.moveTo', { date: fmt.date(date, 'dayMonthYear') }), use({ date }), 'btn-primary')));
    if (fx.date) out.push(btn('date', t('summary.changeDate'), () => toGoal(st, 'ps-race-date')));
    if (fx.days) out.push(btn('days', t('summary.changeDays'), () => toGoal(st, 'ps-days:0')));
    if (fx.test) out.push(btn('test', t('summary.changeTest'), () => { st.draft.testDate = null; resetSummary(st); go(st.steps.indexOf('first')); }));
    if (fx.doctor) out.push(btn('doctor', t('summary.doctorCleared'), use({ doctor: true })));
    if (fx.birthYear) out.push(btn('birth', t('summary.fixBirthYear'), () => { st.dirty = false; st.handle.close('discard'); setTimeout(() => app.dialogs.open('settings', { section: 'profile' }), 220); }));
    fx.goals.forEach(goal => out.push(btn('goal:' + goal, t('summary.goalOpt.' + goal), use({ goal }), 'btn-ghost')));
    return out;
  }
  function resetSummary(st) { st.summary = null; st.summaryKey = null; }
  function stepsNow(st) { return (st.steps = stepsFor(st.draft, { state: app.state(), today: app.today(), reason: st.reason, goal: st.goal })); }
  /** The goal step, also where it was skipped (right after onboarding). */
  function toGoal(st, key) {
    st.goal = true;
    st.dirty = true;
    resetSummary(st);
    go(stepsNow(st).indexOf('goal'));
    focusKey(key);
  }
  function screeningNow(st) { return effectiveScreening(st.draft, ctxOf(st)); }

  /** Phase lane: charts.phaseLane when WP-D3 ships it, else a flex row of phase segments. */
  function phaseLaneNode(weeks, currentIndex) {
    if (charts && typeof charts.phaseLane === 'function') {
      try { return h('div.ps-lane-host', charts.phaseLane(weeks, currentIndex)); } catch (err) { console.error('phaseLane', err); }
    }
    const groups = [];
    weeks.forEach(w => { const last = groups[groups.length - 1]; if (last && last.phase === w.phase) last.n += 1; else groups.push({ phase: w.phase, n: 1 }); });
    return h('ol.ps-lane', groups.map(gr => h('li.ps-lane-seg', { class: 'ps-ph-' + gr.phase, style: { flexGrow: String(gr.n) } },
      h('span.ps-lane-bar', { 'aria-hidden': 'true' }),
      h('span.ps-lane-l', phaseName(gr.phase)),
      h('span.ps-lane-n.num', String(gr.n)))));
  }

  // ---------------------------------------------------------------- flow

  function ctxOf(st) { return { state: app.state(), today: app.today(), reason: st.reason, steps: st.steps, goal: st.goal, test: st.test }; }
  function touch() { if (current) { current.dirty = true; stepsNow(current); } }

  function render() {
    const st = current;
    if (!st) return;
    stepsNow(st);
    if (st.index >= st.steps.length) st.index = st.steps.length - 1;
    const key = st.steps[st.index];
    const body = { goal: goalStep, running: runningStep, race: raceStep, health: healthStep, first: firstStep, summary: summaryStep }[key](st);
    const lead = key === 'health' || (key === 'summary' && st.summary && !st.summary.ok) ? null : t((key === 'first' ? 'first' : key === 'summary' ? 'summary' : key) + '.lead');
    const stepEl = h('div', { class: ['ps-step', 'ps-step-' + key, st.animate ? (st.dir < 0 ? 'ps-in-back' : 'ps-in-next') : null], dataset: { step: key } },
      lead ? h('p.ps-lead', lead) : null,
      h('div.ps-fields', body));
    const focused = root.document.activeElement;
    const focusName = focused && st.root.contains(focused) ? focused.getAttribute('data-key') : null;
    st.root.replaceChildren(st.steps.length > 1 ? progress(st) : null, stepEl);
    if (focusName && !st.animate) {
      const el = st.root.querySelector('[data-key="' + CSS.escape(focusName) + '"]');
      if (el) el.focus({ preventScroll: true });
    }
    const fill = st.root.querySelector('.ps-seg.is-current .ps-seg-fill');
    if (fill) { void fill.offsetWidth; fill.style.setProperty('--f', '1'); }
    if (key === 'goal') liveGoal();
    paintFoot(st);
    if (st.handle) st.handle.setTitle(key === 'health' ? t('screening.title') : t(key + '.title'));
    st.animate = false;
    st.grow = false;
  }

  function paintFoot(st) {
    if (!st.back) return;
    const last = st.index === st.steps.length - 1;
    const key = st.steps[st.index];
    st.back.classList.toggle('is-hidden', st.index === 0);
    st.back.disabled = st.index === 0;
    st.stepText.textContent = st.steps.length > 1 ? t('stepOf', { n: st.index + 1, total: st.steps.length }) : '';
    const label = last ? (key === 'health' ? app.t('common.button.save') : t('summary.create')) : app.t('common.button.next');
    st.next.className = 'btn btn-primary ps-next';
    st.next.disabled = last && key === 'summary' && !(st.summary && st.summary.ok);
    st.next.replaceChildren.apply(st.next, [h('span', label)].concat(last ? [icon('check')] : [icon('arrow-right')]));
  }

  function go(index) {
    const st = current;
    st.dir = index > st.index ? 1 : -1;
    st.index = index;
    st.errors = {};
    st.animate = !motion.prefersReduced();
    st.grow = true;
    render();
    const el = st.root.querySelector('.ps-step [data-key], .ps-step input, .ps-step button');
    if (el && !app.isPhone()) el.focus({ preventScroll: true });
    else if (st.handle) st.handle.panel.focus({ preventScroll: true });
    if (st.handle && st.handle.body) st.handle.body.scrollTop = 0;
  }

  function next() {
    const st = current;
    if (!st) return;
    const key = st.steps[st.index];
    const errors = validateStep(key, st.draft, ctxOf(st));
    if (Object.keys(errors).length) {
      st.errors = errors;
      render();
      const err = st.root.querySelector('.field-error');
      const q = err && err.closest('.ps-q, .field');
      const target = q && q.querySelector('[tabindex="0"], input, button');
      if (target) target.focus({ preventScroll: false });
      return;
    }
    if (st.index < st.steps.length - 1) { go(st.index + 1); return; }
    if (key === 'health' && st.reason === 'screening') { saveScreeningOnly(st); return; }
    create(st);
  }
  function back() { const st = current; if (st && st.index > 0) go(st.index - 1); }

  function saveScreeningOnly(st) {
    const today = app.today();
    if (typeof Store.recordScreening !== 'function') { st.errors = { screening: 'planner-unavailable' }; render(); return; }
    const before = screeningStatus(app.state().training && app.state().training.safety, today).status;
    const r = app.update(s => Store.recordScreening(s, { answers: st.draft.screening.slice() }, { today }), { reason: 'plan-screening', toast: null });
    if (!r.ok) { st.errors = { screening: (r.errors && r.errors[0]) || 'screening-invalid' }; render(); return; }
    st.dirty = false;
    const after = screeningOf(st.draft);
    const hasPlan = !!(app.state().training && app.state().training.plan && app.state().training.plan.status === 'active');
    st.handle.close(true);
    const changed = (before === 'cleared') !== (after === 'cleared');
    app.toast(t(hasPlan && after === 'notCleared' ? 'screening.savedYes' : 'screening.saved'), hasPlan && changed ? { kind: 'success', action: { label: t('screening.regenerate'), run: () => app.dialogs.open('planSetup', { reason: 'regenerate' }) } } : { kind: 'success' });
  }

  function create(st) {
    const r = app.plan.create(planInput(st.draft, ctxOf(st)), { reason: 'plan-create', toast: t('summary.created'), undo: true, render: false });
    if (!r.ok) {
      st.summary = { ok: false, errors: r.errors };
      st.summaryKey = draftKey(st.draft) + st.steps.join();
      render();
      return;
    }
    st.dirty = false;
    st.created = r.plan;
    st.handle.close(true);
  }

  function open(params) {
    if (current && current.handle && current.handle.isOpen()) return current.handle;
    const p = params || {};
    const reason = ['onboarding', 'settings', 'regenerate', 'beginnerSwitch', 'screening'].indexOf(p.reason) >= 0 ? p.reason : 'settings';
    const today = app.today();
    let derivedNow = null;
    try { derivedNow = app.derived(); } catch (e) { derivedNow = null; }
    const draft = draftFromState(app.state(), { today, derived: derivedNow, reason });
    const st = current = {
      handle: null, reason, draft, errors: {}, index: 0, dir: 1, animate: false, grow: true, dirty: false,
      steps: [], summary: null, summaryKey: null, goal: false, test: null, addOpen: false, add: blankRace(today), addErrors: {}, created: null
    };
    st.steps = stepsFor(draft, { state: app.state(), today, reason });
    if (reason === 'beginnerSwitch') st.index = st.steps.indexOf('health') >= 0 && screeningOf(draft) === 'unanswered' ? st.steps.indexOf('health') : st.steps.length - 1;
    st.root = h('div.ps');
    st.back = h('button.btn.btn-ghost.ps-back', { type: 'button', dataset: { key: 'ps-back' }, onClick: back }, icon('arrow-left'), h('span', app.t('common.button.back')));
    st.stepText = h('span.ps-steptext.num', { 'aria-hidden': 'true' });
    st.next = h('button.btn.btn-primary.ps-next', { type: 'button', dataset: { key: 'ps-next' }, onClick: next });
    render();
    st.handle = app.dialogs.create({
      title: t(st.steps[st.index] === 'health' ? 'screening.title' : st.steps[st.index] + '.title'),
      eyebrow: reason === 'screening' ? t('titleScreening') : reason === 'regenerate' ? t('titleRegenerate') : t('eyebrow'),
      kind: 'modal', size: 'md', className: 'ps-dlg dlg-full',
      body: st.root, actions: [st.back, st.stepText, st.next],
      initialFocus: app.isPhone() ? '.dlg-panel' : '.ps-step [data-key]',
      isBusy: () => !!(current && current.dirty),
      beforeClose: result => {
        if (result === true || result === 'discard' || !current || !current.dirty) return true;
        const mine = current;
        app.confirm({ title: t('discard.title'), body: t('discard.body'), confirmLabel: t('discard.confirm'), cancelLabel: app.t('common.button.cancel'), danger: true })
          .then(ok => { if (ok && mine.handle) { mine.dirty = false; mine.handle.close('discard'); } });
        return false;
      },
      onClose: () => {
        const done = current; current = null;
        if (done && done.created) {
          setTimeout(() => { if (app.page() !== 'plan') app.navigate('plan'); else app.refresh(); }, 60);
        }
      }
    });
    const offLang = app.on('language', () => { if (!current) { offLang(); return; } current.summary = null; render(); });
    paintFoot(st);
    return st.handle;
  }

  /**
   * safetyNote() -> the persistent health note for Plan and Home, or null: "talk to a doctor" while a "yes" stands
   * (docs/plan-engine.md §14.4); with an active plan also the questions that are missing or over a year old.
   */
  function safetyNote() {
    const d = app.derived(), sf = d.safety;
    const plan = !!d.plan && d.plan.status !== 'finished';
    if (!sf) return null;
    const missing = plan && (!sf.answered || sf.expired);
    if (!sf.doctor && !missing) return null;
    const el = h('section', { class: ['callout', sf.doctor ? 'callout-danger' : 'callout-warn', 'ps-safety'], 'aria-label': t('screening.' + (sf.doctor ? 'doctorTitle' : 'missingTitle')) },
      icon(sf.doctor ? 'warning' : 'info'),
      h('div.ps-safety-main',
        h('p', h('b', t('screening.' + (sf.doctor ? 'doctorTitle' : 'missingTitle')))),
        h('p', t('screening.' + (sf.doctor ? (plan ? 'doctorPlan' : 'doctorNoPlan') : sf.expired ? 'expired' : 'missing'))),
        h('button.btn.btn-secondary.btn-sm.ps-safety-btn', { type: 'button', dataset: { key: 'safety-questions' }, onClick: () => app.dialogs.open('planSetup', { reason: 'screening' }) },
          t(sf.answered ? 'screening.again' : 'screening.start'))));
    return el;
  }
  UI.planSetup.safetyNote = safetyNote;

  // ---------------------------------------------------------------- states of the plan the runner must see (Plan, Home)

  const noteBtn = (key, label, run, cls) => h('button', { type: 'button', class: ['btn', cls || 'btn-secondary', 'btn-sm'], dataset: { key }, onClick: run }, h('span', label));
  function noteCard(kind, cls, title, texts, buttons) {
    return h('section', { class: ['callout', 'callout-' + kind, 'ps-safety', cls], 'aria-label': title },
      icon(kind === 'info' || kind === 'accent' ? 'info' : 'warning'),
      h('div.ps-safety-main', h('p', h('b', title)), texts.filter(Boolean).map(x => h('p', fmt.typo(x))),
        buttons.length ? h('div.btn-row.ps-note-row', buttons) : null));
  }
  const plannerText = (key, params) => (I18n.has('planner.' + key) ? app.t('planner.' + key, displayParams(params)) : null);

  /**
   * healthNote(plan) -> the card of Materialized.health (docs/plan-engine.md §14): stop and see a professional, a pain that
   * lasts or is coming back from, illness and the return after it, a serious "yes" until a doctor clears the runner; or null.
   */
  function healthNote(plan) {
    const hl = plan && plan.health;
    if (!hl || !hl.state) return null;
    const own = 'health.' + (I18n.has('planSetup.health.' + hl.state + '.title') ? hl.state : 'other');
    const params = Object.assign({}, hl.params, isKey(hl.until) ? { until: hl.until } : {}, isKey(hl.since) ? { since: hl.since } : {});
    const title = plannerText('health.' + hl.code + '.title', params) || t(own + '.title');
    const text = plannerText('health.' + hl.code + '.text', params) || t(own + '.text');
    const until = isKey(hl.until) && hl.until >= app.today() ? t('health.until', { date: fmt.date(hl.until, 'dayMonth') }) : null;
    const buttons = [];
    if (hl.confirm === 'painClear') buttons.push(noteBtn('health-pain-clear', t('health.painClear'), () => {
      app.confirm({ title: t('health.painClearTitle'), body: t('health.painClearBody'), confirmLabel: t('health.painClear'), cancelLabel: app.t('common.button.cancel') })
        .then(ok => { if (ok) app.plan.confirmSafety('pain'); });
    }));
    if (hl.confirm === 'doctor') buttons.push(noteBtn('health-doctor-clear', t('health.doctorClear'), () => {
      app.confirm({ title: t('health.doctorClearTitle'), body: t('health.doctorClearBody'), confirmLabel: t('health.doctorClear'), cancelLabel: app.t('common.button.cancel') })
        .then(ok => { if (ok) app.plan.confirmSafety('doctor'); });
    }));
    if (hl.confirm === 'screening' || hl.state === 'doctor') buttons.push(noteBtn('safety-questions', t('screening.again'), () => app.dialogs.open('planSetup', { reason: 'screening' }), hl.confirm === 'screening' ? 'btn-secondary' : 'btn-ghost'));
    return noteCard(hl.state === 'stop' || hl.state === 'doctor' ? 'danger' : hl.state === 'painReturn' || hl.state === 'illReturn' ? 'info' : 'warn', 'ps-health ps-health-' + hl.state, title, [text, until], buttons);
  }

  /** "Byl to ten test?": a run on the test day the planner cannot tell from the test (Materialized.test.confirm 'run'). */
  function testRunNote(plan) {
    const ts = plan && plan.test;
    if (!ts || ts.state !== 'needsConfirm' || ts.confirm !== 'run' || !ts.attempt) return null;
    const run = (app.state().runHistory || []).find(r => r.id === ts.attempt.runId);
    if (!run) return null;
    const talk = ts.kind === 'talkTest';
    const exact = talk || (run.distance >= 4.95 && run.distance <= 5.2);
    const yes = () => {
      if (exact) { const r = app.plan.confirmTestRun(run.id); if (!r.ok) app.toast(errText((r.errors || [])[0]), { kind: 'error' }); return; }
      askTestTime(run);
    };
    const short = !talk && run.distance < 4.95;
    return noteCard('accent', 'ps-testrun', t('testRun.title'), [
      t('testRun.text', { date: fmt.date(run.date, 'dayMonth'), distance: fmt.kmUnit(run.distance, { trim: true }), time: fmt.duration(run.movingSeconds), test: t('first.' + (talk ? 'talkTest' : 'timeTrial')) }),
      short ? t('testRun.short') : exact ? null : t('testRun.longer')
    ], [
      short ? null : noteBtn('testrun-yes', t('testRun.yes'), yes, 'btn-primary'),
      noteBtn('testrun-no', t('testRun.no'), () => app.plan.rejectTestRun(run.id))
    ].filter(Boolean));
  }
  /** "Proběhl test?": the test day passed without a run, which may still come in (Materialized.test.confirm 'missed'). */
  function testMissedNote(plan) {
    const ts = plan && plan.test;
    if (!ts || ts.state !== 'needsConfirm' || ts.confirm !== 'missed' || !isKey(ts.missed)) return null;
    return noteCard('accent', 'ps-testmissed', t('testRun.missedTitle'), [t('testRun.missedText', { date: fmt.date(ts.missed, 'dayMonth') })], [
      noteBtn('testmissed-log', t('testRun.missedLog'), () => app.dialogs.open('run', { mode: 'new', date: ts.missed, prefill: { type: 'test5k', distance: 5, planSessionId: ts.sessionId } }), 'btn-primary'),
      noteBtn('testmissed-no', t('testRun.missedNo'), () => app.plan.testMissed(ts.missed))
    ]);
  }
  /** A test that was run but gives no result (state 'attempted'): why, and the run to correct. It is never asked for again at once. */
  function attemptedNote(plan) {
    const ts = plan && plan.test;
    if (!ts || ts.state !== 'attempted' || !ts.problem || !I18n.has('plan.test.problem.' + ts.problem)) return null;
    const id = ts.runId || (ts.attempt && ts.attempt.runId);
    const run = (app.state().runHistory || []).find(r => r.id === id);
    return noteCard('info', 'ps-attempted', t('testRun.attempted'), [app.t('plan.test.problem.' + ts.problem)],
      run ? [noteBtn('testrun-open', t('testRun.open'), () => app.dialogs.open('run', { mode: 'edit', runId: run.id }))] : []);
  }
  /** The whole recording is longer than the test: asks for the 5 km time; the rest stays as an easy run. */
  function askTestTime(run) {
    const input = h('input.input.input-num', { type: 'text', inputmode: 'decimal', placeholder: '24:30', autocomplete: 'off', dataset: { key: 'testrun-time' } });
    const errBox = h('div');
    const cancel = noteBtn('testrun-cancel', app.t('common.button.cancel'), () => dlg.close(false), 'btn-secondary');
    const ok = noteBtn('testrun-save', t('testRun.save'), save, 'btn-primary');
    const form = h('form.form', { onSubmit: e => { e.preventDefault(); save(); } },
      h('p.ps-lead2', t('testRun.timeText', { distance: fmt.kmUnit(run.distance, { trim: true }), time: fmt.duration(run.movingSeconds) })),
      app.components.create('field', { label: t('testRun.time'), control: input }), errBox);
    function save() {
      const seconds = parseTime(input.value);
      const r = isNum(seconds) ? app.plan.confirmTestRun(run.id, { seconds }) : { ok: false, errors: [seconds === undefined ? 'test-time-required' : 'targetFormat'] };
      if (r.ok) { dlg.close(true); return; }
      errBox.replaceChildren(fieldError((r.errors || [])[0] || 'test-time-invalid'));
      input.focus();
    }
    const dlg = app.dialogs.create({ title: t('testRun.title'), size: 'sm', kind: 'modal', body: form, actions: [cancel, ok], initialFocus: input });
    return dlg;
  }

  /** After a race inside the plan (tune-up, or the goal race of a rolling plan): why the next days are so easy. */
  function afterRaceNote(plan) {
    const ar = plan && plan.afterRace;
    if (!ar || (plan.finish && plan.finish.over)) return null;
    const until = isKey(ar.until) ? ar.until : null, quality = isKey(ar.noQualityUntil) ? ar.noQualityUntil : null;
    if (!until && !quality || (until || quality) < app.today() && (quality || until) < app.today()) return null;
    return noteCard('info', 'ps-afterrace', t('afterRace.title'), [
      t('afterRace.text', { distance: isNum(ar.km) ? fmt.kmUnit(ar.km, { trim: true }) : '' }),
      [quality ? t('afterRace.quality', { date: fmt.date(quality, 'dayMonth') }) : null, until ? t('afterRace.until', { date: fmt.date(until, 'dayMonth') }) : null].filter(Boolean).join(' ')
    ], []);
  }

  /** stateNotes() -> every note Plan and Home must show above the rest, most serious first (never throws). */
  function stateNotes() {
    try {
      const d = app.derived(), plan = d.plan && d.plan.status !== 'finished' ? d.plan : null;
      const health = healthNote(plan);
      const doctorCard = !!health && plan.health.state === 'doctor';
      return [health, doctorCard ? null : safetyNote(), testRunNote(plan), testMissedNote(plan), attemptedNote(plan), afterRaceNote(d.plan)].filter(Boolean);
    } catch (err) { console.error('planSetup.stateNotes', err); return [safetyNote()].filter(Boolean); }
  }
  UI.planSetup.stateNotes = stateNotes;

  app.dialogs.register('planSetup', { open });
})(globalThis);
