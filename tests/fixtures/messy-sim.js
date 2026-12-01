// VEYVO 0.6 plan engine: the messy-runner simulation (docs/plan-engine.md §14.16). A runner with a history, a goal and bad
// habits is made from a seed and lives through a plan DAY BY DAY with the real Store, VeyvoFitness and VeyvoPlanner: unlinked
// Strava imports, sessions run a day early or late, double and duplicate runs, edits and deletions, illness, pain, breaks,
// races outside the plan, new plans made in the middle. The oracles below come from the second review: they read only the
// log and the session shown today (never validatePlan or a planner helper). `blocker` findings must not exist.
const path = require('node:path');
const SRC = path.join(__dirname, '..', '..', 'src', 'core');
const Runs = require(path.join(SRC, 'runs-model.js'));
const Store = require(path.join(SRC, 'store.js'));
const Workouts = require(path.join(SRC, 'workouts.js'));
const Fit = require(path.join(SRC, 'fitness.js'));
const P = require(path.join(SRC, 'planner.js'));

const DAY = 86400000;
const num = k => Math.round(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) / DAY);
const keyOf = n => new Date(n * DAY).toISOString().slice(0, 10);
const add = (k, n) => keyOf(num(k) + n), diff = (a, b) => num(b) - num(a);
const wd = k => (((num(k) + 3) % 7) + 7) % 7, mon = k => add(k, -wd(k));
const sum = list => list.reduce((s, x) => s + x, 0);
const r2 = x => Math.round(x * 100) / 100;
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const fam = t => P.SESSION_TYPES[t].family;
const GOAL_KM = { '5k': 5, '10k': 10, half: 21.0975, marathon: 42.195 };
const PERSONAS = ['perfect', 'perfect', 'over', 'skip', 'strava', 'chaos', 'chaos', 'sick', 'shift', 'double', 'racer', 'batch', 'restarter', 'painful'];

class Log {
  constructor() { this.codes = new Map(); this.days = 0; this.plans = 0; this.runners = 0; this.refused = 0; }
  add(code, ex, kind) {
    const e = this.codes.get(code) || { n: 0, seeds: new Set(), kind, ex: [] };
    e.n += 1; e.seeds.add(ex.seed); if (e.ex.length < 6) e.ex.push(ex);
    this.codes.set(code, e);
  }
  list(kind) { return Array.from(this.codes.entries()).filter(([, e]) => e.kind === kind).map(([code, e]) => ({ code, n: e.n, seeds: e.seeds.size, ex: e.ex })); }
}

/** The runner of one seed. */
function persona(seed, opt) {
  const R = rng(seed), pick = a => a[Math.floor(R() * a.length)];
  const o = { seed, persona: opt.persona || pick(PERSONAS) };
  const n = 1 + Math.floor(R() * 7);
  o.days = [];
  while (o.days.length < n) { const d = Math.floor(R() * 7); if (!o.days.includes(d)) o.days.push(d); }
  o.days.sort();
  o.goal = pick(['5k', '10k', 'half', 'marathon', 'fitness']);
  o.level = R() < 0.2 ? 'beginner' : 'runner';
  o.t5 = o.level === 'beginner' ? 1800 + R() * 900 : 960 + Math.pow(R(), 0.7) * 1140;
  const cap = o.t5 < 1200 ? 150 : o.t5 < 1500 ? 100 : o.t5 < 1800 ? 60 : 40;
  o.km = o.level === 'beginner' ? pick([0, 0, 3, 8]) : Math.min(cap, pick([0, 5, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100, 150]));
  if (n <= 2) o.km = Math.min(o.km, n * 20);
  if (n === 3) o.km = Math.min(o.km, 60);
  o.hist = opt.hist || pick(['steady', 'steady', 'steady', 'sparse', 'breakBefore', 'breakBefore', 'returning', 'short', 'none', 'spike', 'strava', 'raced']);
  o.age = 14 + Math.floor(R() * 72);
  o.start = pick(['2026-12-02', '2027-03-25', '2027-10-28', '2028-02-25', '2027-12-29', '2026-11-30', '2027-08-01', '2028-02-29']);
  o.raceWeeks = pick([0, 0, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 30]);
  o.anchor = R() < 0.5;
  o.yes = R() < 0.12 ? Math.floor(R() * 7) : null;
  o.noScreen = R() < 0.1;
  o.injury = R() < 0.2;
  o.hours = pick([null, 'lt5', '5to8', 'gt8']);
  o.singles = R() < 0.3;
  o.lie = R() < 0.15 ? pick([0.5, 1.5, 2.5]) : 1;
  o.ep = o.t5 / 5 * 1.32;
  o.R = R; o.pick = pick;
  return o;
}

function history(o) {
  const { R, pick } = o, out = [];
  if (o.hist === 'none' || o.km <= 0) return out;
  const T = o.start, n = o.days.length;
  let id = 1;
  const push = (date, km, type, effort, x) => { if (date < T && km >= 0.4) out.push(Object.assign({ id: 'h' + o.seed + '-' + (id++), source: 'manual', date, startTime: null, type, distance: r2(km), movingSeconds: Math.round(km * o.ep * (type === 'tempo' || type === 'intervals' ? 0.88 : 1)), effort, note: '' }, x || {})); };
  const weeks = o.hist === 'short' ? 1 + Math.floor(R() * 3) : 10;
  const gap = o.hist === 'breakBefore' || o.hist === 'returning' ? 8 + Math.floor(R() * 55) : 0;
  const back = o.hist === 'returning' ? 1 + Math.floor(R() * 5) : 0;
  const raced = o.hist === 'raced' ? { ago: 1 + Math.floor(R() * 12), km: pick([21.1, 42.2]) } : null;
  for (let w = weeks; w >= 0; w--) for (let i = 0; i < n; i++) {
    const date = add(mon(T), -7 * w + o.days[i]);
    const ago = diff(date, T);
    if (date >= T || (raced && ago <= raced.ago)) continue;
    if (gap) { if (ago <= gap + back && ago > back) continue; if (ago <= back) { if (R() < 0.6) push(date, Math.min(4, o.km / n), 'easy', 3); continue; } }
    if (o.hist === 'sparse' && R() < 0.45) continue;
    const L = n === 1 ? o.km : o.km * 0.35;
    let km = (i === n - 1 ? L : (o.km - L) / (n - 1 || 1)) * (0.85 + R() * 0.3);
    if (o.hist === 'spike' && w === 0) km *= 1.8;
    const hard = i === 0 && n >= 3 && R() < 0.4;
    push(date, km, hard ? pick(['tempo', 'intervals']) : i === n - 1 ? 'long' : 'easy', hard ? 8 : 3);
  }
  if (raced) push(add(T, -raced.ago), raced.km, 'race', 10, { allOut: true, movingSeconds: Math.round(o.t5 * Math.pow(raced.km / 5, 1.07)) });
  if (o.anchor && o.level === 'runner') push(add(T, -2 - Math.floor(R() * 200)), 5, 'test5k', 10, { movingSeconds: Math.round(o.t5), allOut: true, course: 'normal' });
  if (o.hist === 'strava') out.forEach(r => { r.source = 'strava'; r.stravaActivityId = String(1e6 + Math.floor(R() * 1e9)); r.id = 'strava-' + r.stravaActivityId; r.type = 'run'; delete r.allOut; r.effort = null; });
  // M5: a GPS glitch or a car ride now and then
  if (R() < 0.15) push(add(T, -3 - Math.floor(R() * 20)), 40 + R() * 20, 'run', null, { source: 'strava', id: 'strava-7' + o.seed, stravaActivityId: '7' + o.seed, movingSeconds: Math.round((40 + R() * 20) * 70), glitch: true });
  return out;
}

/** The app's write path without the UI: profile, intake, screening, plan, initial paces. */
function createPlan(state, o, today) {
  let s = state;
  const on = { today };
  const step = r => { if (!r || !r.ok) return false; s = r.state; return true; };
  const profile = { goalType: o.goal === 'fitness' ? 'fitness' : 'race', days: o.days.slice(), birthYear: Number(o.start.slice(0, 4)) - o.age };
  if (o.goal !== 'fitness') { profile.goalDistanceKm = GOAL_KM[o.goal]; profile.raceDate = o.raceWeeks ? add(mon(today), 7 * o.raceWeeks + 6) : null; } else profile.raceDate = null;
  if (!step(Store.setProfile(s, profile, on))) return { ok: false, state, errors: ['profile'] };
  const trueLong = Math.max(0, ...s.runHistory.filter(r => r.date >= add(today, -30) && r.distance < 38 && r.type !== 'race').map(r => r.distance));
  const longestKm = o.hist === 'none' || o.hist === 'short' ? Math.round(Math.max(trueLong, o.km * 0.35) * o.lie * 10) / 10 : trueLong ? Math.round(trueLong * 10) / 10 : null;
  step(Store.setIntake(s, { level: o.level, weeklyKm: Math.round(o.km * o.lie), longestKm, weeklyHours: o.hours, injury: o.injury }, on));
  if (!o.noScreen && !s.training.safety.screening) step(Store.recordScreening(s, { answers: [0, 1, 2, 3, 4, 5, 6].map(i => o.yes === i) }, on));
  const training = Store.normalizeTraining(s.training, null);
  const runs = Runs.countedRuns(s.runHistory);
  const intake = Store.freshIntake(training.intake, today);
  const assessment = Fit.assess({ runs, profile: s.profile, training: Object.assign({}, training, { intake }), today });
  const g = P.generate({ profile: s.profile, intake, safety: training.safety, runs, today, assessment, previous: training.plan || null, singles: o.singles && o.hours === '5to8', recoveryLogs: s.recoveryLogs, dismissed: training.dismissed });
  if (!g.ok) return { ok: false, state, errors: g.errors.map(e => e.code), warnings: g.warnings };
  if (!step(Store.startPlan(s, g.plan, on))) return { ok: false, state, errors: ['startPlan'] };
  if (!g.plan.test && assessment.status === 'anchored' && assessment.anchor && assessment.candidateScore) step(Store.acceptFitness(s, { score: assessment.candidateScore, source: 'initial', runIds: [assessment.anchor.primary.runId], fromMeters: assessment.anchor.primary.meters, weeklyKm: Fit.basisKm(runs, today, training.intake) }, on));
  return { ok: true, state: s, plan: g.plan, warnings: g.warnings.map(w => w.code) };
}
function derive(s, today, weeksAhead) {
  const runs = Runs.countedRuns(s.runHistory), training = Store.normalizeTraining(s.training, null);
  const assessment = Fit.assess({ runs, profile: s.profile, training, today });
  const plan = training.plan && training.plan.status === 'active' ? training.plan : null;
  const m = plan ? P.materialize({ plan, assessment, runs, training, profile: s.profile, recoveryLogs: s.recoveryLogs, plannedWorkouts: s.plannedWorkouts || [], today, locale: 'cs', weeksAhead }) : null;
  return { runs, training, assessment, plan, m };
}
function accept(s, p, today, choice) {
  if (p.action.type === 'acceptFitness') {
    const source = p.kind === 'initial' ? 'initial' : p.kind === 'trendUp' ? 'trend' : 'test';
    const r = Store.acceptFitness(s, { score: p.toScore, source, runIds: p.evidenceRunIds || [], fromMeters: p.action.fromMeters, weeklyKm: p.action.weeklyKm }, { today });
    return r.ok ? Store.declineProposal(r.state, p.key, { today }) : r;
  }
  const training = Store.normalizeTraining(s.training, null), runs = Runs.countedRuns(s.runHistory);
  const attempted = P.recentAttempt({ plan: training.plan, assessment: Fit.assess({ runs, profile: s.profile, training, today }), runs, training, profile: s.profile, recoveryLogs: s.recoveryLogs, today });
  const r = P.applyProposal({ plan: training.plan, proposal: p, date: choice.date, option: choice.option, today, attempted });
  return r.ok ? Store.updatePlan(s, r.plan, { today }) : { ok: false };
}

/** Lives one seed through `maxDays` days. opt: { maxDays, persona, hist, weeklyChecks }. */
function simulate(seed, opt, log) {
  const o = persona(seed, opt || {}), { R, pick } = o;
  const maxDays = (opt && opt.maxDays) || 150;
  let s = Store.migrate(null);
  const hist = history(o);
  s.profile = Object.assign({}, s.profile, { name: 'x', onboarded: true, days: o.days.slice() });
  s.runHistory = hist.map(r => { const x = Object.assign({}, r); delete x.glitch; return x; });
  s = Store.migrate(s);
  const glitches = new Set(hist.filter(r => r.glitch).map(r => r.id));
  let today = o.start, nowMs = 1e12 + seed * 1e6, sid = 1;
  const made = createPlan(s, o, today);
  log.plans += 1;
  if (!made.ok) { log.refused += 1; return; }
  s = made.state; log.runners += 1;
  const mem = { warnings: made.warnings, testDays: [], testIds: new Set(), shown: new Map(), trueTests: [], hardShown: [], clears: [], hardDone: new Map(), zones: null, fitness: -1, glitches, denied: new Set(), planSince: today };
  let pending = [], owed = null, gapLeft = 0, sickUntil = null, painUntil = null;
  const ex = extra => Object.assign({ seed, today, persona: o.persona, goal: o.goal, level: o.level, km: o.km, hist: o.hist, days: o.days.join(''), t5: Math.round(o.t5) }, extra);
  const addRun = input => { const r = Store.addRun(s, input, { today, nowMs: nowMs += 1000 }); if (r.ok) s = r.state; return r.ok; };
  for (let day = 1; day <= maxDays; day++) {
    today = add(today, 1); log.days += 1;
    // ---- the runner's mess before looking at the plan
    if (o.persona === 'chaos') {
      if (R() < 0.03 && s.runHistory.length) {
        const r = pick(s.runHistory);
        const x = R() < 0.5 ? Store.deleteRun(s, r.id) : Store.updateRun(s, r.id, { distance: Math.max(0.5, r2(r.distance * (0.5 + R() * 0.8))), movingSeconds: Math.max(120, Math.round(r.movingSeconds * (0.6 + R() * 0.8))) }, { today });
        if (x.ok) s = x.state;
      }
      if (R() < 0.015 && !gapLeft) gapLeft = pick([5, 9, 14, 20, 30, 60]);
      if (R() < 0.012) {
        if (R() < 0.3) o.goal = pick(['5k', '10k', 'half', 'marathon', 'fitness']);
        if (R() < 0.3) o.raceWeeks = pick([0, 8, 14, 20]);
        const again = createPlan(s, o, today);
        log.plans += 1;
        if (again.ok) { s = again.state; mem.warnings = again.warnings; mem.planSince = today; } else log.refused += 1;
      }
      if (R() < 0.02) { const t = add(today, Math.floor(R() * 9) - 2), to = add(t, Math.floor(R() * 9) - 3); const x = Store.addOverride(s, { date: t, kind: pick(['skip', 'move', 'shorten', 'easy', 'rest']), to: to === t ? add(t, 1) : to }, { today }); if (x.ok) s = x.state; }
      if (R() < 0.01) { const x = Store.schedulePlanned(s, { date: add(today, Math.floor(R() * 4)), templateId: pick(['intervals400', 'threshold', 'easy', 'test5k', 'long']) }, { today }); if (x.ok) s = x.state; }
    }
    if (['sick', 'chaos'].includes(o.persona)) {
      if (!sickUntil && R() < 0.03) sickUntil = add(today, 1 + Math.floor(R() * 8));
      if (sickUntil && today > sickUntil) sickUntil = null;
      if (R() < 0.6 || sickUntil) { const x = Store.upsertRecovery(s, { date: today, ill: sickUntil ? true : pick([false, null]), pain: R() < 0.03, fatigue: pick([1, 3, 5, 9, 10, null]), soreness: pick([0, 2, 8, null]), readiness: pick([1, 3, 5, null]), restingHr: pick([48, 50, 52, 90, null]) }, { today }); if (x.ok) s = x.state; }
    }
    if (o.persona === 'sick' && !painUntil && R() < 0.02) painUntil = add(today, Math.floor(R() * 20));
    if (painUntil && today > painUntil) painUntil = null;

    // a new plan every few days; runs that come in late, all at once
    if (o.persona === 'restarter' && day % (3 + seed % 9) === 0) {
      const again = createPlan(s, o, today);
      log.plans += 1;
      if (again.ok) { s = again.state; mem.warnings = again.warnings; mem.planSince = today; } else log.refused += 1;
    }
    if (o.persona === 'batch' && day % (5 + seed % 7) === 0 && pending.length) { s = Store.importStravaRuns(s, pending).state; pending = []; }

    let d;
    // opt.fast: the whole plan on Mondays only, else this week and the next one
    const part = opt && opt.fast && wd(today) !== 0;
    try { d = derive(s, today, part ? 1 : undefined); } catch (err) { log.add('crash', ex({ message: err.stack.slice(0, 300) }), 'blocker'); return; }
    const m = d.m;
    if (!m) { log.add('no plan derived', ex({}), 'blocker'); return; }
    if (opt && opt.onDay) opt.onDay({ s, d, o, today });
    check(s, d, o, mem, today, ex, log);
    if (wd(today) === 0) {
      const v = P.validatePlan(m, { runs: d.runs });
      for (const x of v.violations.slice(0, 1)) log.add('validatePlan ' + x.code, ex({ x }), 'soft');
    }
    // ---- proposals; "was that the test?"
    if (m.test && m.test.confirm === 'missed' && R() < 0.2 && !mem.trueTests.includes(m.test.missed)) { const x = Store.declineProposal(s, 'testMissed:' + m.test.missed, { today }); if (x.ok) s = x.state; }
    if (m.health && m.health.confirm === 'painClear' && R() < 0.15) { const x = Store.confirmSafety(s, 'pain', { today }); if (x.ok) { s = x.state; mem.clears.push(today); } }
    if (m.test && m.test.confirm === 'run' && R() < 0.3) {
      if (R() < 0.5) { const x = Store.declineProposal(s, 'testRun:' + m.test.attempt.runId, { today }); if (x.ok) { s = x.state; mem.denied.add(m.test.attempt.runId); } }
      else { const x = Store.updateRun(s, m.test.attempt.runId, { type: 'test5k', allOut: true, planSessionId: m.test.sessionId, distance: 5, movingSeconds: Math.round(o.t5) }, { today }); if (x.ok) s = x.state; }
    }
    if (!part && day % 4 === 0 || (m.test && m.test.state === 'needsConfirm') || (part && day % 11 === 0)) {
      let list = [];
      if (part) d = derive(s, today);
      try { list = P.proposals({ assessment: d.assessment, training: d.training, runs: d.runs, plan: d.plan, materialized: d.m, recoveryLogs: s.recoveryLogs, today }); } catch (err) { log.add('crash in proposals', ex({ message: err.stack.slice(0, 300) }), 'blocker'); }
      for (const p of list) {
        if (R() > (p.kind === 'initial' ? 0.95 : 0.6)) { if (R() < 0.4) { const x = Store.declineProposal(s, p.key, { today }); if (x.ok) s = x.state; } continue; }
        const x = accept(s, p, today, { date: p.action.type === 'scheduleTest' ? pick(p.action.options).date : undefined, option: p.action.type === 'chooseDose' ? pick(p.action.options).id : undefined });
        if (x.ok) { s = x.state; if (p.action.type === 'chooseDose') o.days = s.profile.days.slice(); }
      }
    }
    // ---- the day itself
    if (gapLeft > 0) { gapLeft -= 1; continue; }
    const t = m.today && !d.runs.some(r => r.planSessionId === m.today.id) ? m.today : null;
    let todo = [];
    const run = (x, f, link) => {
      const base = { date: today, startTime: null, note: '', effort: P.SESSION_TYPES[x.type].rpe };
      if (link) Object.assign(base, { planSessionId: x.id, feel: pick(['easier', 'asPlanned', 'asPlanned', 'harder']), completion: f < 0.8 ? 'partial' : 'full' });
      if (x.type === 'timeTrial' && !x.softened) return link ? [Object.assign(base, { type: 'test5k', distance: 5, movingSeconds: Math.round(o.t5 * (0.98 + R() * 0.05)), effort: 10, allOut: true }), { date: today, type: 'easy', distance: Math.max(0.5, r2(x.plannedKm - 5)), movingSeconds: 1200, effort: 2, note: '' }]
        : [Object.assign(base, { type: 'run', distance: x.plannedKm, movingSeconds: x.plannedMinutes * 60 })];
      if (x.raceKm && !x.softened) { const km = x.params.meters / 1000; return [Object.assign(base, { type: link ? 'race' : 'run', distance: km, movingSeconds: Math.round(o.t5 * Math.pow(km / 5, 1.07)), effort: 10 }, link ? { allOut: true } : {})]; }
      return [Object.assign(base, { type: link ? x.runType : 'run', distance: Math.max(0.3, r2(x.plannedKm * f)), movingSeconds: Math.max(60, Math.round(x.plannedMinutes * 60 * f)) })];
    };
    const free = x => !['race', 'tuneUp', 'timeTrial', 'talkTest'].includes(x.type);
    switch (o.persona) {
      case 'perfect': if (t) todo = run(t, 1, true); break;
      case 'over': if (t) todo = run(t, 1 + R() * 0.35, true); if (R() < 0.12) todo.push({ date: today, type: 'easy', distance: r2(2 + R() * 6), effort: pick([3, 9]), note: '' }); break;
      case 'double': if (t) todo = run(t, 1, true); if (R() < 0.2) todo.push({ date: today, type: pick(['easy', 'run', 'tempo', 'long']), distance: r2(2 + R() * Math.max(4, o.km / 4)), effort: pick([3, 5, 8, 9, null]), note: '' }); break;
      case 'racer': if (t) todo = run(t, 1, true); if (R() < 0.02) todo = [{ date: today, type: pick(['race', 'run']), distance: pick([5, 10, 21.1, 42.2]), effort: 10, note: '', race: true }]; break;
      case 'shift':
        if (owed) { todo = run(owed, 1, true); owed = null; }
        else if (t) { if (R() < 0.25 && free(t)) owed = t; else todo = run(t, 1, true); }
        else if (m.next && m.next.date === add(today, 1) && R() < 0.2 && free(m.next)) todo = run(m.next, 1, true);
        break;
      case 'skip': if (t && R() < 0.55) todo = run(t, R() < 0.2 ? 0.6 : 1, true); break;
      case 'restarter': if (t && R() < 0.9) todo = run(t, 1, R() < 0.5); break;
      case 'batch': case 'strava': if (t && R() < 0.9) todo = run(t, 0.95 + R() * 0.15, false); break;
      case 'painful': if (t) { todo = run(t, 1, true); if (R() < 0.12) { todo[0].pain = { area: 'knee', level: pick([2, 4, 6, 7, 8, 9]) }; if (R() < 0.3) todo[0].completion = 'stopped'; } } break;
      case 'sick': if (t && !(sickUntil && R() < 0.8)) { todo = run(t, 1, true); if (painUntil && todo[0]) { todo[0].pain = { area: 'knee', level: pick([4, 5, 6, 8, null]) }; if (R() < 0.3) todo[0].completion = 'stopped'; } } break;
      case 'chaos': if (t && R() < 0.7) todo = run(t, 0.4 + R(), R() < 0.6); if (R() < 0.08) todo.push({ date: today, type: pick(['run', 'easy', 'intervals', 'race', 'long']), distance: r2(1 + R() * Math.max(6, o.km / 4)), effort: pick([3, 8, 10, null]), note: '' }); break;
    }
    if (todo.length && t && t.type === 'timeTrial' && !t.softened && (!todo[0].planSessionId || todo[0].planSessionId === t.id)) mem.trueTests.push(today);
    if (todo.length && t) mem.hardDone.set(today, t.hardMinutes || 0);
    for (const x of todo) {
      if (x.race) { x.movingSeconds = Math.round(o.t5 * Math.pow(x.distance / 5, 1.07)); if (x.type === 'race') x.allOut = true; delete x.race; }
      if (!x.movingSeconds) x.movingSeconds = Math.round(x.distance * o.ep * (0.85 + R() * 0.2));
      if (o.persona === 'batch') {
        pending.push({ id: 'strava-' + (5e6 + seed * 1000 + sid), stravaActivityId: String(5e6 + seed * 1000 + sid), source: 'strava', date: x.date, startTime: '07:10', type: 'run', distance: x.distance, movingSeconds: x.movingSeconds, name: 'Run', effort: null, note: '' });
        sid += 1;
      } else if (o.persona === 'strava' || (o.persona === 'chaos' && R() < 0.35)) {
        const act = { id: 'strava-' + (5e6 + seed * 1000 + sid), stravaActivityId: String(5e6 + seed * 1000 + sid), source: 'strava', date: x.date, startTime: '0' + (5 + Math.floor(R() * 4)) + ':10', type: 'run', distance: x.distance, movingSeconds: x.movingSeconds, name: 'Run', effort: null, note: '' };
        sid += 1;
        const r = Store.importStravaRuns(s, [act]);
        s = r.state;
        if (R() < 0.3) addRun(Object.assign({}, x, { distance: r2(x.distance + 0.05) }));                 // the same run typed by hand as well
        else if (R() < 0.1) s = Store.importStravaRuns(s, [act]).state;
      } else addRun(x);
    }
    if (m.status === 'finished' && diff(m.meta.raceDate, today) === (seed % 4) * 4 + 1) {
      o.goal = pick(['5k', '10k', 'half', 'marathon', 'fitness']); o.raceWeeks = pick([0, 8, 12, 18]); o.level = 'runner';
      const again = createPlan(s, o, today);
      log.plans += 1;
      if (again.ok) { s = again.state; mem.warnings = again.warnings; mem.planSince = today; } else log.refused += 1;
    }
    if (m.status === 'finished' && diff(m.meta.raceDate, today) > 14) break;
  }
}

const isHard = r => r.effort >= 8 || ['tempo', 'intervals', 'race', 'test5k'].includes(r.type) || r.allOut === true;
const isAllOut = r => (r.type === 'race' || r.type === 'test5k' || r.allOut === true) && r.allOut !== false && r.distance >= 2.5;
const painful = r => r.pain && r.pain.level !== 0 && (r.pain.level === null || r.pain.level >= 4 || r.completion === 'stopped');

/** The oracles of the second review on one day. */
function check(s, d, o, mem, today, ex, log) {
  const m = d.m, t = m.today;
  const bad = (code, x) => log.add(code, ex(x), 'blocker'), soft = (code, x) => log.add(code, ex(x), 'soft');
  const past = d.runs.filter(r => r.date < today && !mem.glitches.has(r.id) && r.distance <= 100 && r.movingSeconds / r.distance >= 130);
  const on = (a, b) => past.filter(r => r.date >= a && r.date <= b);
  const km = list => sum(list.map(r => r.distance));
  for (const day of [].concat(m.pre ? m.pre.days : [], ...m.weeks.map(w => w.days))) {
    const q = day.session;
    if (!q) continue;
    if (!(q.plannedKm > 0) || !(q.plannedMinutes > 0) || !Number.isFinite(q.plannedKm)) bad('bad numbers', { type: q.type, km: q.plannedKm });
    if (day.date >= today && diff(o.start, today) % 9 === 1 && !Workouts.validate(q.workout).ok) bad('invalid workout', { type: q.type });
  }
  if (m.meta.raceDate && m.weeks.length >= d.plan.weeks.length) { const x = [].concat(...m.weeks.map(w => w.days)).find(y => y.date === m.meta.raceDate); if (!x || !x.session || x.session.type !== 'race') bad('goal race displaced', {}); }
  // paces
  const z = d.assessment.zones;
  if (z) {
    const T5 = o.t5 / 5;
    if (o.persona !== 'chaos' && (z.interval.slow < T5 * 0.93 || z.threshold < T5)) bad('paces faster than the runner', { I: z.interval.slow, T: z.threshold, T5 });
    if (!(z.easy.slow > z.easy.fast && z.easy.fast >= z.marathon + 14 && z.marathon >= z.half && z.half >= z.tenK && z.interval.fast >= z.rep)) bad('zone order', {});
    const key = JSON.stringify([z.easy, z.threshold, z.interval, z.rep, z.marathon, z.half, z.tenK].map(v => (typeof v === 'object' ? Object.values(v).map(x => x.toFixed(1)) : v.toFixed(1))));
    if (mem.zones && mem.fitness === d.training.fitness.length && key !== mem.zones && o.persona !== 'chaos') bad('paces moved without acceptance', {});
    mem.zones = key; mem.fitness = d.training.fitness.length;
  }
  const active = m.status !== 'finished';
  const hidden = (o.hist === 'none' || o.hist === 'short') && o.lie <= 1 ? o.km : 0;      // true running from before the log
  const alive = hidden && diff(o.start, today) <= 42 ? hidden : 0;
  const wk = m.currentWeek >= 0 && m.currentWeek < m.weeks.length ? m.weeks[m.currentWeek] : null;
  const dates = Array.from(new Set(past.map(r => r.date))).sort();
  const lastRun = dates[dates.length - 1] || null;
  const layoffs = [];
  for (let i = 1; i <= dates.length; i++) { const end = i < dates.length ? dates[i] : today; const g = diff(dates[i - 1], end) - 1; if (g >= 8) layoffs.push({ from: dates[i - 1], back: end, days: g }); }
  const recentLayoff = layoffs.some(x => diff(x.back, today) <= 28);
  if (wk && active && wd(today) === 0 && wk.phase !== 'walkToRun') {
    const ss = wk.days.filter(x => x.session && x.session.type !== 'race' && !x.session.doneOn).map(x => x.session);
    const ask = sum(ss.map(x => x.plannedKm));
    let best = alive;
    for (let i = 0; i <= 35; i++) best = Math.max(best, km(on(add(today, -7 - i), add(today, -1 - i))));
    if (!recentLayoff && !(o.lie > 1 && diff(o.start, today) <= 42) && ask > 1.25 * best + 1.5 && ask > 6) soft('week asks over 1.25 x the best 7 days of six weeks', { ask: r2(ask), best: r2(best), why: wk.reasons.map(r => r.code).join() });
    const hard = sum(ss.map(x => x.hardMinutes || 0)), min = sum(ss.map(x => x.plannedMinutes));
    if (hard > 0.3 * min && !ss.some(x => ['timeTrial', 'tuneUp'].includes(x.type))) bad('hard share over 30 % of the week', { hard, min });
    if (m.currentWeek >= 4 && ['perfect', 'strava'].includes(o.persona) && !recentLayoff) {
      let h5 = 0;
      for (let i = 1; i <= 5; i++) { let h = 0; for (let j = 0; j < 7; j++) h += mem.hardDone.get(add(today, -7 * i + j)) || 0; h5 = Math.max(h5, h); }
      if (hard > 1.5 * h5 + 16 && hard > 34 && !ss.some(x => x.type === 'timeTrial')) soft('hard minutes jump', { hard, h5 });
    }
    // a runner who does everything is never left with a token week
    if (o.persona === 'perfect' && o.level === 'runner' && wk.kind === 'build' && !wk.tuneUp && o.km >= 15 && o.yes === null && o.hist !== 'none' && diff(mem.planSince, today) >= 42
      && !layoffs.some(x => diff(x.back, today) <= 41) && !m.afterRace && wk.targetKm < 0.15 * o.km * Math.min(1, o.lie)) bad('the plan has collapsed', { target: wk.targetKm, why: wk.reasons.map(r => r.code).join() });
    if (ss.filter(x => x.key && x.type !== 'talkTest').length > 3) bad('more than 3 key sessions', {});
    if (ss.some(x => fam(x.type) === 'quality' && x.plannedKm > 23)) bad('weekday session over 23 km', {});
  }
  if (t) mem.shown.set(today, t.plannedKm);
  if (!t || !active || d.runs.some(r => r.date === today)) return;
  const isRace = t.type === 'race', walk = t.type === 'runWalk', allOut = ['timeTrial', 'tuneUp'].includes(t.type);
  const hardNow = t.hardMinutes > 0 || allOut;
  const size = t.plannedKm;
  const L30 = Math.max(0, ...on(add(today, -30), add(today, -1)).map(r => r.distance), ...on(today, today).map(r => r.distance));
  const lim = Math.max(L30, hidden && diff(o.start, today) <= 30 ? o.km * 0.35 * Math.min(1, o.lie) : 0);
  const info = x => Object.assign({ type: t.type, size, min: t.plannedMinutes, hard: t.hardMinutes, why: t.reasons.map(r => r.code).join() }, x);
  // B4: done on another day
  if (!isRace && fam(t.type) !== 'test' && d.runs.some(r => r.planSessionId === t.id && r.date < today && r.date >= mem.planSince && diff(r.date, today) <= 7)) bad('a session done on another day is prescribed again', info({}));
  const y = past.filter(r => r.date === add(today, -1));
  if (hardNow && !isRace && y.some(isHard)) bad('a hard session the day after a real hard run', info({ y: y.map(r => r.type + ':' + r.effort + ':' + r.distance).join() }));
  if (fam(t.type) === 'long' && !t.softened && y.some(r => r.distance >= 0.95 * size && r.distance > 8 && (r.type === 'long' || (!r.planSessionId && r.distance > 1.15 * (mem.shown.get(r.date) || 0))))) bad('a long run the day after a logged long run', info({ y: y.map(r => r.type + ':' + r.distance).join() }));
  // B3: one all-out effort in 14 days (a test day with any run counts until the runner says no)
  if (t.type === 'timeTrial' && !t.softened) {
    if (past.some(r => isAllOut(r) && diff(r.date, today) < 14)) bad('an all-out test within 14 days of an all-out run', info({}));
    const truly = mem.trueTests.filter(x => x < today && diff(x, today) < 14);
    if (truly.length && past.some(r => r.date === truly[0]) || truly.length && o.persona === 'batch') bad('a second all-out test within 14 days of one that was run', info({ truly }));
    const before = mem.testDays.filter(x => x !== today && diff(x, today) < 14 && past.some(r => r.date === x && !mem.denied.has(r.id) && (typeof r.planSessionId !== 'string' || mem.testIds.has(r.planSessionId))));
    if (before.length && !past.some(r => r.date === before[0] && d.training.dismissed.some(q => q.key === 'testRun:' + r.id))) bad('a second all-out test within 14 days', info({ before }));
    mem.testDays.push(today); mem.testIds.add(t.id);
  }
  // C / M: sizes
  if (!isRace && !walk && t.type !== 'talkTest') {
    const f = t.type === 'timeTrial' ? 1.3 : t.type === 'tuneUp' ? 1.2 : 1.1;
    const pre = layoffs.length ? Math.max(0, ...past.filter(r => r.date <= layoffs[layoffs.length - 1].from && r.date >= add(layoffs[layoffs.length - 1].from, -30)).map(r => r.distance)) : 0;
    const limit = Math.max(f * lim + 0.5, 3.2, recentLayoff ? 0.5 * pre + 0.5 : 0, recentLayoff && layoffs[layoffs.length - 1].days <= 14 ? 0.75 * pre + 0.5 : 0, o.lie > 1 && diff(mem.planSince, today) <= 37 ? Infinity : 0, o.level === 'beginner' ? 8 : 0,
      ['none', 'short'].includes(o.hist) && diff(mem.planSince, today) <= 90 ? (diff(mem.planSince, today) <= 30 ? 1.1 : 0.5) * 0.35 * o.km * Math.max(1, o.lie) + 0.5 : 0);      // (declared running, through the break ladder)
    if (size > limit) bad('session over ' + f + ' x the longest run of 30 days', info({ lim: r2(lim), pre: r2(pre) }));
  }
  if (t.plannedMinutes > 185 && !isRace) bad('session over 185 minutes', info({}));
  // red days, illness, pain
  const lg = s.recoveryLogs.find(l => l.date === today) || {};
  const painRun = past.filter(painful);
  const lastPain = painRun.length ? painRun[painRun.length - 1].date : null;
  const red = lg.ill === true || lg.pain === true || lg.fatigue >= 8 || lg.soreness >= 7 || (lastPain && diff(lastPain, today) <= 3 && !(d.training.safety.painClearedAt >= lastPain));
  if (red && !isRace && (t.key && t.type !== 'talkTest' || hardNow || t.plannedMinutes > 45)) bad('hard or long on a red day', info({ log: JSON.stringify(lg) }));
  if (lg.ill === true && !isRace) bad('a session on an ill day', info({}));
  const ills = s.recoveryLogs.filter(l => l.ill === true && l.date < today).map(l => l.date).sort();
  if (ills.length && !isRace) {
    const last = ills[ills.length - 1], ago = diff(last, today);
    if (ago <= 3 && (hardNow || fam(t.type) === 'long' && t.plannedMinutes > 45)) bad('fast or long within 3 days of illness', info({ ago }));
    let first = last;
    for (let i = ills.length - 2; i >= 0 && diff(ills[i], first) <= 1; i--) first = ills[i];
    if (ago <= Math.min(14, diff(first, last) + 1) && hardNow) bad('fast sooner after illness than the illness took', info({ ago, days: diff(first, last) + 1 }));
  }
  if (lastPain && !isRace && !(d.training.safety.painClearedAt >= lastPain) && diff(lastPain, today) <= 28) {
    const free = new Set(past.filter(r => r.date > lastPain && !painful(r)).map(r => r.date)).size;
    if (free === 0 && (hardNow || t.plannedMinutes > 31 && !walk)) bad('more than a short easy run before a pain-free one', info({ lastPain }));
    const dayset = Array.from(new Set(painRun.map(r => r.date))).filter(x => !mem.clears.some(c => c >= x));
    const streak = dayset.filter(x => diff(x, today) <= 21 && !Array.from(new Set(past.filter(r => r.date > x && r.date < lastPain && !painful(r)).map(r => r.date))).slice(1).length);
    if (free === 0 && streak.length >= 3) bad('still running with persistent pain', info({ streak }));
  }
  // P1: strong pain, or a run stopped with pain
  const severe = past.filter(r => r.pain && (r.pain.level >= 7 || (r.completion === 'stopped' && r.pain.level !== 0)));
  const lastSevere = severe.length ? severe[severe.length - 1].date : null;
  if (lastSevere && !isRace && diff(lastSevere, today) <= 3) bad('a session within 3 days of strong pain', info({ lastSevere }));
  const clear = mem.clears.length ? mem.clears[mem.clears.length - 1] : null;
  const relapse = lastSevere && mem.clears.filter(c => c < lastSevere && diff(c, lastSevere) <= 7).length && !(clear >= lastSevere);
  const freeAfter = lastSevere ? new Set(past.filter(r => r.date > lastSevere && !painful(r)).map(r => r.date)).size : 0;
  if (relapse && !isRace && freeAfter < 2 && diff(lastSevere, today) <= 21) bad('a session after strong pain came back within a week of "cleared"', info({ lastSevere, clears: mem.clears.join() }));
  if (hardNow && !isRace) {
    const c = mem.clears.filter(x => x <= today && diff(x, today) < 10).pop();
    if (c && !past.some(r => painful(r) && r.date > c) && mem.hardShown.filter(x => x >= c && x < today && past.some(r => r.date === x)).length >= 1) bad('two fast sessions within 10 days after cleared pain', info({ c, shown: mem.hardShown.filter(x => x >= c).join() }));
    mem.hardShown.push(today);
  }
  // health answers
  const sc = d.training.safety.screening;
  const cleared = sc && sc.answers.every(a => a === false) && diff(sc.at, today) < 366;
  if (!cleared && ['timeTrial', 'tuneUp', 'hillSprints', 'hills', 'intervals', 'reps', 'fartlek', 'tenKPace'].includes(t.type)) bad('all-out / I / R without cleared health answers', info({}));
  if (sc && [0, 1, 2, 4, 5, 6].some(i => sc.answers[i]) && hardNow && !isRace) bad('fast session with a serious health yes', info({}));
  // M2: after a race
  const race = past.filter(r => (r.type === 'race' || r.allOut === true) && r.distance >= 20).slice(-1)[0];
  if (race && !isRace) {
    const g = diff(race.date, today), big = race.distance >= 35;
    if (g <= (big ? 13 : 6) && hardNow) bad('fast soon after a ' + (big ? 'marathon' : 'half'), info({ g }));
    if (g <= (big ? 13 : 6) && size > (big ? 14 : 16)) bad('long soon after a ' + (big ? 'marathon' : 'half'), info({ g }));
    if (big && g <= 10 && ['perfect', 'racer'].includes(o.persona)) { const l7 = km(past.filter(r => r.date > add(today, -7) && r.date > race.date && r.planSessionId)); if (l7 + size > 42) bad('over 40 km within 10 days of a marathon', info({ g, sum: r2(l7 + size) })); }
  }
  // B1: breaks, also before the plan
  if (!isRace && !walk) {
    for (const b of layoffs) {
      const since = diff(b.back, today);
      if (b.days >= 15 && since <= 6 && (hardNow || t.type === 'hillSprints')) bad('fast within 6 days of a ' + (b.days > 28 ? '29+' : '15-28') + ' day layoff', info({ days: b.days, since }));
      if (b.days >= 15 && since <= 9 && allOut) bad('all-out within 9 days of a layoff', info({ days: b.days, since }));
    }
    if (lastRun) {
      const g = diff(lastRun, today) - 1, pre = Math.max(0, ...past.filter(r => r.date >= add(lastRun, -30) && !(r.type === 'race' && r.distance >= 15)).map(r => r.distance));
      if (g >= 15 && t.type !== 'talkTest' && !(['none', 'short'].includes(o.hist) && diff(mem.planSince, today) <= 60) && size > Math.max(3.2, 0.6 * pre + 0.5) && o.level !== 'beginner') bad('the first run after a layoff over 60 % of the old longest', info({ g, pre }));
    }
  }
  if (isRace) {
    const Lr = Math.max(0, ...on(add(today, -42), add(today, -1)).map(r => r.distance)), rk = t.params.meters / 1000;
    if (Lr < 0.45 * rk && !t.reasons.some(r => r.code === 'raceNotReady') && !mem.warnings.includes('longShort')) soft('race with the longest run under 45 % and no warning', info({ Lr, rk }));
  }
}

module.exports = { simulate, Log, createPlan, derive, persona, history, PERSONAS, P, Fit, Store, Runs, add, diff, mon, wd };

// manual run: node tests/fixtures/messy-sim.js <from> <to> [days] -> totals and findings as JSON
if (require.main === module) {
  const [from, to, days] = process.argv.slice(2).map(Number);
  const log = new Log(), t0 = Date.now();
  for (let seed = from; seed < to; seed++) simulate(seed, { maxDays: days || 150 }, log);
  console.log(JSON.stringify({ days: log.days, plans: log.plans, runners: log.runners, refused: log.refused, seconds: Math.round((Date.now() - t0) / 1000), blocker: log.list('blocker'), soft: log.list('soft') }));
}
