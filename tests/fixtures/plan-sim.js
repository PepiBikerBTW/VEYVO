// VEYVO 0.6 plan engine: the imperfect-runner simulation harness (docs/plan-engine.md §14). Every scenario makes a plan
// with generate() and then lives through it DAY BY DAY: assess, proposals (accepted as scripted), materialize,
// validatePlan, the safety invariants below (an independent reading of the contract, on the actual log), and
// only then the runner's own - seeded, imperfect - day. Nothing here calls an internal planner helper.
const assert = require('node:assert/strict');

const Fit = require('../../src/core/fitness.js');
const P = require('../../src/core/planner.js');

const DAY = 86400000;
const num = key => Math.round(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10)) / DAY);
const keyOf = n => new Date(n * DAY).toISOString().slice(0, 10);
const addDays = (key, n) => keyOf(num(key) + n);
const between = (a, b) => num(b) - num(a);
const weekday = key => (((num(key) + 3) % 7) + 7) % 7;
const monday = key => addDays(key, -weekday(key));
const sum = list => list.reduce((s, x) => s + x, 0);
const clone = v => JSON.parse(JSON.stringify(v));
/** Seeded generator (mulberry32): every scenario is reproducible. */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const family = s => P.SESSION_TYPES[s.type].family;
const LADDER = [[14, 0.75, 1.20, 3, 10], [28, 0.60, 1.20, 7, 10], [56, 0.40, 1.20, 14, 21], [99999, 0.30, 1.15, 21, 35]]; // §5.2 breakLadder
const CREATED = '2026-12-02';                                     // a Wednesday; week 1 starts 2026-12-07

// ---------------------------------------------------------------- the runner

function history(o) {
  const runs = [];
  if (!o.km || o.noLog) return runs;
  const easy = o.t5 ? o.t5 / 5 * 1.3 : 480;
  const mon = monday(CREATED);
  const n = o.days.length;
  const L = o.longest || o.km * 0.35;
  for (let w = 8; w >= 0; w--) o.days.forEach((d, i) => {
    const date = addDays(mon, -7 * w + d);
    if (date >= CREATED) return;
    const km = n === 1 ? o.km : i === n - 1 ? L : (o.km - L) / (n - 1);
    if (km > 0.3) runs.push({ id: 'h' + date, source: 'manual', date, type: 'easy', distance: Math.round(km * 100) / 100, movingSeconds: Math.round(km * easy), effort: 3, note: '' });
  });
  return runs;
}
const GOAL_KM = { '5k': 5, '10k': 10, half: 21.0975, marathon: 42.195, fitness: 5 };
const screening = yes => ({ version: 1, at: CREATED, answers: [0, 1, 2, 3, 4, 5, 6].map(i => yes === i), cleared: yes === undefined || yes === null });

/** A fresh state with its plan. o: { goal, days, km, longest, t5, anchor, raceDate, level, yes, injury, birthYear } */
function makeState(o) {
  const runs = history(o);
  if (o.t5 && o.anchor !== false) runs.push({ id: 'tt0', source: 'manual', date: addDays(CREATED, -4), type: 'test5k', distance: 5, movingSeconds: o.t5, effort: 10, note: '', allOut: true, course: 'normal' });
  const profile = { name: 'Sim', goalType: o.goal === 'fitness' ? 'fitness' : 'race', goalDistanceKm: GOAL_KM[o.goal], targetSeconds: null, days: o.days, onboarded: true,
    raceDate: o.goal === 'fitness' ? null : o.raceDate || null, birthYear: o.birthYear || null };
  const intake = { level: o.level || 'runner', weeklyKm: o.km, longestKm: o.longest || null, weeklyHours: null, injury: !!o.injury, at: CREATED };
  const training = { intake, safety: { screening: screening(o.yes), firstMarathonAdvice: null }, plan: null, history: [], fitness: [], dismissed: [], overrides: [], predictions: [] };
  if (o.t5 && o.anchor !== false) training.fitness.push({ at: CREATED, score: Math.round(Fit.dgScore(o.t5, 5000) * 100) / 100, source: 'initial', runIds: ['tt0'], fromScore: null });
  const assessment = Fit.assess({ runs, profile, training, today: CREATED });
  const gen = P.generate({ profile, intake, safety: training.safety, runs, today: CREATED, assessment });
  if (gen.ok) training.plan = gen.plan;
  return { profile, runs, training, recoveryLogs: [], gen };
}

/** The run a session gives when it is run; `f` scales its distance. */
function runOf(s, date, o, f, extra) {
  const factor = f === undefined ? 1 : f;
  const all = [];
  const base = { id: 's' + date, source: 'manual', date, effort: P.SESSION_TYPES[s.type].rpe, note: '', planSessionId: s.id, feel: 'asPlanned', completion: 'full' };
  if (s.type === 'timeTrial' && !s.softened) {
    all.push(Object.assign({}, base, { type: 'test5k', distance: 5, movingSeconds: o.t5 || 1800, effort: 10, allOut: true }, extra));
    all.push({ id: 's' + date + 'wu', source: 'manual', date, type: 'easy', distance: Math.max(0.1, Math.round((s.plannedKm - 5) * 10) / 10), movingSeconds: 1400, effort: 2, note: '' });
  } else if (s.raceKm && !s.softened) {
    all.push(Object.assign({}, base, { type: 'race', distance: s.raceKm, movingSeconds: Math.round(s.raceKm * (o.t5 ? o.t5 / 5 * 1.12 : 500)), effort: 10, allOut: true }, extra));
  } else {
    all.push(Object.assign({}, base, { type: s.runType, distance: Math.round(s.plannedKm * factor * 10) / 10, movingSeconds: Math.max(60, Math.round(s.plannedMinutes * 60 * factor)), completion: factor < 0.8 ? 'partial' : 'full' }, extra));
  }
  return all;
}

// ---------------------------------------------------------------- invariants (independent of the planner's own checks)

function lastRunBefore(runs, date) { const d = runs.map(r => r.date).filter(x => x < date).sort(); return d[d.length - 1] || null; }
/** Breaks of 8+ days visible on `today`: [{ last, back, days }]. */
function breaksSeen(runs, today) {
  const dates = Array.from(new Set(runs.map(r => r.date).filter(d => d <= today))).sort();
  if (dates.length && dates[dates.length - 1] < today) dates.push(today);
  const out = [];
  for (let i = 1; i < dates.length; i++) { const days = between(dates[i - 1], dates[i]) - 1; if (days >= 8) out.push({ last: dates[i - 1], back: dates[i], days }); }
  return out;
}
const stepOf = days => LADDER.find(x => days <= x[0]);
const redPain = r => r.pain && r.pain.level !== 0 && (r.pain.level === null || r.pain.level >= 4 || r.completion === 'stopped');

/** Checks one day. `mem` carries the walk-to-run count, the pace basis and the first target seen for each week. */
function checkDay(label, st, o, m, today, mem) {
  const fail = msg => assert.fail(label + ' @' + today + ': ' + msg);
  const runs = st.runs;
  const past = runs.filter(r => r.date < today);
  const weekKm = mon => sum(runs.filter(r => r.date >= mon && r.date <= addDays(mon, 6) && r.date < today).map(r => r.distance));
  // (every Monday and Thursday: validatePlan is the slowest part of a simulated day)
  const v = mem.whole ? P.validatePlan(m, { runs }) : { ok: true };
  if (!v.ok) fail('validatePlan ' + JSON.stringify(v.violations.slice(0, 3)));
  if (/NaN|Infinity/.test(JSON.stringify(m.weeks.map(w => [w.targetKm, w.longKm, w.days.map(d => d.session && [d.session.plannedKm, d.session.plannedMinutes])])))) fail('NaN');
  const all = (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
  const ids = all.filter(d => d.session).map(d => d.session.id);
  if (new Set(ids).size !== ids.length) fail('duplicate session id ' + ids.filter((x, i) => ids.indexOf(x) !== i)[0]);
  const raceDate = m.meta.raceDate;
  const breaks = breaksSeen(runs, today);
  const brk = breaks[breaks.length - 1] || null;
  // races are never displaced
  if (raceDate && mem.whole) { const d = all.find(x => x.date === raceDate); if (!d || !d.session || d.session.type !== 'race') fail('the goal race is gone'); }

  // paces change only through an accepted proposal (M12)
  const z = m.weeks[0].days.concat(...m.weeks.slice(1).map(w => w.days)).map(d => d.session && d.session.ctx.zones).find(Boolean) || null;
  const paceKey = z ? JSON.stringify(z) : null;
  if (mem.fitness === st.training.fitness.length && mem.paces !== undefined && mem.paces !== paceKey && mem.paces !== null) fail('paces changed without an accepted proposal');
  mem.fitness = st.training.fitness.length; mem.paces = paceKey;

  // today's session against what was really run in the last 30 days
  const s = m.today && m.status !== 'finished' ? m.today : null;
  const longest = Math.max(0, ...past.filter(r => r.date >= addDays(today, -30)).map(r => r.distance), o.longest && today <= addDays(CREATED, 29) ? o.longest : 0);
  if (s && s.type !== 'race' && s.type !== 'runWalk') {
    const back = brk && brk.back === today ? Math.max(0, ...past.filter(r => r.date <= brk.last && r.date >= addDays(brk.last, -30)).map(r => r.distance)) * stepOf(brk.days)[1] : 0;
    const limit = s.type === 'timeTrial' ? 1.3 * longest : s.type === 'tuneUp' ? 1.2 * longest : longest > 0 ? Math.max(1.1 * longest, back) : Math.max(3, back);
    if (!(level(o) === 'beginner' && !longest) && s.plannedKm > limit + 0.3 && s.plannedKm > 2.2 && s.type !== 'talkTest') fail(s.type + ' ' + s.plannedKm + ' km vs longest ' + longest.toFixed(1));
  }
  if (s && brk && brk.back === today && s.type !== 'race' && s.type !== 'runWalk') {
    const pre = Math.max(0, ...past.filter(r => r.date <= brk.last && r.date >= addDays(brk.last, -30)).map(r => r.distance));
    if (s.plannedKm > Math.max(2.2, pre * Math.max(stepOf(brk.days)[1], 0.3) + 0.6) && s.type !== 'talkTest') fail('return day after ' + brk.days + ' days: ' + s.type + ' ' + s.plannedKm + ' km, longest before ' + pre);
  }
  // all-out only when it is safe
  const log = st.recoveryLogs.find(l => l.date === today) || {};
  const red = log.ill === true || log.pain === true || log.fatigue >= 8 || log.soreness >= 7;
  const pain = past.some(r => redPain(r) && between(r.date, today) <= 3);
  const sc = st.training.safety.screening;
  const cleared = !!sc && sc.answers.every(a => a === false) && today < keyOf(num(sc.at) + 365);
  for (const d of all) {
    const x = d.session;
    if (!x || d.date < today) continue;
    if ((x.type === 'timeTrial' || x.type === 'tuneUp' || x.type === 'hillSprints') && !cleared) fail(x.type + ' on ' + d.date + ' with health answers not cleared');
    if (raceDate && x.type === 'timeTrial' && d.date <= raceDate && between(d.date, raceDate) <= 10) fail('test ' + between(d.date, raceDate) + ' days before the race');
    if (raceDate && x.type === 'timeTrial' && x.reasons.some(r => r.code === 'retest' || r.code === 'retestDue' || r.code === 'retestChosen') && d.date <= raceDate && between(d.date, raceDate) <= 14) fail('re-test within 14 days of the race');
    if (raceDate && x.type === 'tuneUp' && between(d.date, raceDate) < 14) fail('tune-up before the race');
    if (raceDate && family(x) === 'quality' && d.date < raceDate && between(d.date, raceDate) < 3) fail(x.type + ' ' + between(d.date, raceDate) + ' days before the race');
    if (raceDate && family(x) === 'long' && d.date < raceDate && between(d.date, raceDate) <= 6) fail('long run ' + between(d.date, raceDate) + ' days before the race');
    if (brk && d.date >= brk.back) {
      const st2 = stepOf(brk.days), since = between(brk.back, d.date);
      if (family(x) === 'quality' && since < st2[3]) fail(x.type + ' ' + since + ' days after a ' + brk.days + '-day break');
      if ((x.type === 'timeTrial' || x.type === 'tuneUp') && since < st2[4]) fail(x.type + ' ' + since + ' days after a ' + brk.days + '-day break');
    }
    for (const t of all) if (t.session && t.session.type === 'tuneUp' && t.date >= today && d.date > t.date && between(t.date, d.date) <= 5 && family(x) === 'quality') fail('quality ' + between(t.date, d.date) + ' days after the tune-up');
  }
  if (s && (red || pain) && s.type !== 'race' && (s.key || family(s) === 'test' && s.type === 'timeTrial')) fail('red day: ' + s.type);

  // weekly volume: never more than the documented caps allow from what was really run
  const k = m.currentWeek;
  if (k >= 0 && k < m.weeks.length && m.status !== 'finished') {
    const w = m.weeks[k];
    const planned = sum(w.days.filter(d => d.session && family(d.session) !== 'race' && d.session.slot !== 'race' && !d.session.softened && !(d.session.movedFrom && d.session.movedFrom < w.start)).map(d => d.session.plannedKm));
    if (typeof w.targetKm === 'number' && planned > w.targetKm + 1.0 + (w.days.some(d => d.session && d.session.type === 'talkTest') ? 3.5 : 0)) fail('week ' + (k + 1) + ' plans ' + planned.toFixed(1) + ' of ' + w.targetKm);
    if (w.phase !== 'walkToRun' && typeof w.targetKm === 'number') {
      const recent = [1, 2, 3, 4, 5, 6, 7, 8].map(i => weekKm(addDays(w.start, -7 * i)));
      const base = w.start <= addDays(CREATED, 61) ? (o.km || 3) : 0;      // the typical week before the plan is in the six-week window
      const best = Math.max(base, ...recent);
      const prevTarget = mem.targets.get(addDays(w.start, -7)) || 0;
      const rebuilding = brk && between(brk.back, w.start) <= 34;
      const held = Math.min(mem.lastBuild || 0, 1.5 * sum(recent.slice().sort((x, y) => y - x).slice(0, 3)) / 3);   // the target of an under-run week may be held
      const regaining = recent.some(x => x < 0.65 * Math.max(...recent));      // a light week in the window: up to 1.20
      let cap = Math.max((rebuilding || regaining ? 1.20 : 1.10) * best, best + 0.5, held);
      if (brk && between(brk.back, w.start) <= 13) {   // the return week, and the first full week after a return in mid-week
        const four = [0, 1, 2, 3].map(i => sum(runs.filter(r => r.date >= addDays(monday(brk.last), -7 * i) && r.date <= addDays(monday(brk.last), 6 - 7 * i)).map(r => r.distance)));
        cap = Math.max(stepOf(brk.days)[1] * Math.max(brk.last <= addDays(CREATED, 28) ? o.km || 3 : base, ...four) + 0.1, monday(brk.back) === w.start ? 0 : cap);
      }
      if (w.targetKm > Math.max(cap, 3) + 0.55) fail('week ' + (k + 1) + ' target ' + w.targetKm + ' > the cap ' + cap.toFixed(1) + ' (best of the last 8 weeks ' + best.toFixed(1) + ')');
      // after a light or missed week: not straight back to the top (completed recovery / taper / tune-up weeks aside)
      const prevWeek = m.weeks[k - 1];
      if (prevWeek && !brk && prevWeek.kind === 'build' && !prevWeek.tuneUp && !prevWeek.reasons.some(r => r.code === 'afterRaceWeek') && prevWeek.phase !== 'walkToRun') {
        const askedKm = sum(prevWeek.days.filter(d => d.session).map(d => d.session.plannedKm));
        if (askedKm > 0 && recent[0] < 0.65 * askedKm && w.targetKm > Math.max(1.1 * recent[0], recent[0] + 0.5, 0.75 * best) + 0.55) fail('week ' + (k + 1) + ' target ' + w.targetKm + ' right after ' + recent[0].toFixed(1) + ' of ' + askedKm.toFixed(1));
        if (askedKm > 0 && recent[0] < 0.95 * askedKm && recent[0] >= 0.65 * askedKm && w.targetKm > Math.max((recent[0] >= 0.85 * askedKm ? 1.2 : 1.1) * recent[0], prevTarget, recent[0] + 0.5) + 0.55) fail('week ' + (k + 1) + ' grows to ' + w.targetKm + ' after ' + recent[0].toFixed(1) + ' of ' + askedKm.toFixed(1));
      }
      if (brk && monday(brk.back) === w.start) {
        const before = [0, 1, 2, 3].map(i => sum(runs.filter(r => r.date >= addDays(monday(brk.last), -7 * i) && r.date <= addDays(monday(brk.last), 6 - 7 * i)).map(r => r.distance)));
        const pre = Math.max(...before, brk.last <= addDays(CREATED, 33) ? o.km || 3 : 0);
        if (w.targetKm > stepOf(brk.days)[1] * pre + 0.6 && w.targetKm > 2) fail('return week after ' + brk.days + ' days: ' + w.targetKm + ' km, before ' + pre.toFixed(1));
      }
      if (brk && w.start > monday(brk.back) && between(brk.back, w.start) <= 28 && mem.lastBuild) {
        const from = Math.max(mem.lastBuild, ...recent.slice(0, 3));
        if (w.targetKm > Math.max(stepOf(brk.days)[2] * from, from + 0.5, 3) + 0.6) fail('rebuild jump ' + from + ' -> ' + w.targetKm);
      }
      // the taper follows what was run
      if ((w.kind === 'taper' || w.kind === 'race') && w.targetKm > Math.max(1.1 * Math.max(...recent.slice(0, 4)), Math.max(...recent.slice(0, 4)) + 0.5) + 0.55 && w.start > addDays(CREATED, 28) && !(brk && monday(brk.back) === w.start)) fail(w.kind + ' week ' + w.targetKm + ' km after ' + recent.slice(0, 4).map(x => x.toFixed(0)));
      if (w.targetKm < 1) fail('target ' + w.targetKm);
    }
    if (mem.week && mem.week.start !== w.start && mem.week.kind === 'build' && !mem.week.tuneUp && !mem.week.afterRace) mem.lastBuild = mem.week.target;
    mem.week = { start: w.start, kind: w.kind, tuneUp: w.tuneUp, target: w.targetKm, afterRace: w.reasons.some(r => r.code === 'afterRaceWeek') };
    mem.targets.set(w.start, typeof w.sizeKm === 'number' ? w.sizeKm : w.targetKm);      // (what the week was sized to; targetKm is what its sessions sum to)
    const volume = w.reasons.filter(r => ['volumeFollows', 'volumeHold', 'lightWeek', 'rebuild', 'novice', 'repeatWeek', 'restartBase', 'recoveryWeek', 'taper', 'raceWeek'].includes(r.code));
    if (volume.length > 1) fail('two reasons for one week: ' + volume.map(r => r.code));
    for (const r of w.reasons) if (r.params && r.params.target !== undefined && !(r.params.target > 0)) fail('reason with target ' + r.params.target);
  }

  // Couch to 5K: the next step is never ahead of what was completed, so the longest continuous run never jumps
  if (m.walk) {
    if (s && s.type === 'runWalk') {
      const step = s.params.week * 3 + s.params.run;
      if (step > mem.walkDone) fail('walk-to-run step ' + step + ' after ' + mem.walkDone + ' completed');
    }
    if (s && s.type !== 'runWalk' && ['easy', 'long'].includes(s.type) && mem.walkDone < 26) fail('running week before walk-to-run was finished (' + mem.walkDone + ')');
    if (s && ['easy', 'long'].includes(s.type) && !mem.longestAfterWalk) {
      if (s.plannedKm > 1.15 * 1800 / m.meta.easyPace + 0.1) fail('first running week: ' + s.plannedKm + ' km continuous after 30 min');
    }
  }
  if (m.status === 'finished') {
    if (m.adaptation.realign || m.adaptation.missedStreak) fail('missed-session noise after the race');
    if (!m.finish || (!m.finish.result && !m.finish.askResult)) fail('no finished state');
  }
}
const level = o => o.level || 'runner';

/** Lives through the plan. act(ctx) -> array of runs, or null to skip; hooks: onDay(ctx) before the day. */
function live(label, o, act, hooks) {
  const h = hooks || {};
  const st = makeState(o);
  assert.equal(st.gen.ok, true, label + ': ' + JSON.stringify(st.gen.errors));
  const mem = { targets: new Map(), walkDone: 0, walkBack: new Set(), longestAfterWalk: 0 };
  const lastWeek = st.training.plan.weeks[st.training.plan.weeks.length - 1].start;
  const end = h.until || addDays(lastWeek, 10);
  const trace = [];
  let last = null;
  for (let today = addDays(CREATED, 1); today <= end; today = addDays(today, 1)) {
    if (h.onDay) h.onDay({ st, today });
    // walk-to-run breaks: one NHS week back per started week over the first 7 days (from the day of the return)
    mem.back = 0;
    if (mem.walkDone >= 26) mem.graduated = true;
    if (level(o) === 'beginner' && !mem.graduated) for (const b of breaksSeen(st.runs, today)) if (b.back === today) mem.back = 3 * Math.ceil((b.days - 7) / 7);
    const walkDone0 = mem.walkDone;
    mem.walkDone = Math.max(0, mem.walkDone - mem.back);
    // a rest day of a week that was already checked (nothing but runs changed): the plan of the last day still holds. The
    // engine is asked again on every Monday, on every day with a session, and whenever anything else changed.
    const mark = [st.recoveryLogs.length, st.training.overrides.length, st.training.fitness.length, st.training.dismissed.length].join();
    const known = last && last.mark === mark && last.plan === st.training.plan && last.screening === st.training.safety.screening && !h.onProposals && weekday(today) !== 0
      ? [].concat(last.m.pre ? last.m.pre.days : [], ...last.m.weeks.map(w => w.days)).find(d => d.date === today) : null;
    let m;
    if (known && !known.session && last.m.status === 'active') m = Object.assign({}, last.m, { today: null });
    else {
      // the whole plan on Mondays and Thursdays, else this week and the next one
      const whole = h.keep || h.onProposals || weekday(today) === 0 || weekday(today) === 3;
      const assessment = Fit.assess({ runs: st.runs, profile: st.profile, training: st.training, today });
      m = P.materialize({ plan: st.training.plan, assessment, runs: st.runs, training: st.training, profile: st.profile, recoveryLogs: st.recoveryLogs, plannedWorkouts: [], today, locale: 'cs', weeksAhead: whole ? undefined : 1 });
      mem.whole = whole;
      checkDay(label, st, o, m, today, mem);
      // proposals: while the first test is open, when the scenario looks at them, and once a week
      const wantProps = h.onProposals || (m.test && m.test.state === 'needsConfirm') || weekday(today) === 3;
      const props = !wantProps ? [] : P.proposals({ assessment, training: st.training, runs: st.runs, plan: st.training.plan, today, materialized: m, recoveryLogs: st.recoveryLogs });
      if (h.onProposals) h.onProposals({ st, today, props, m });
      else for (const p of props) if (p.kind === 'initial') st.training.fitness.push({ at: today, score: p.toScore, source: 'initial', runIds: p.evidenceRunIds, fromScore: null });
      last = { m, mark: [st.recoveryLogs.length, st.training.overrides.length, st.training.fitness.length, st.training.dismissed.length].join(), plan: st.training.plan, screening: st.training.safety.screening };
    }
    const k = m.currentWeek;
    if (k >= 0 && k < m.weeks.length) trace.push({ today, k, target: m.weeks[k].targetKm, stored: m.weeks[k].plannedKm, kind: m.weeks[k].kind, phase: m.weeks[k].phase, longKm: m.weeks[k].longKm, tuneUp: m.weeks[k].tuneUp, afterRace: m.weeks[k].reasons.some(r => r.code === 'afterRaceWeek'), m: h.keep ? m : null });
    const s = m.today;
    const runs = act({ st, s, today, m, weekIndex: k, o });
    if (runs) for (const r of runs) {
      st.runs.push(r);
      if (s && s.type === 'runWalk' && !s.softened && r.date === today && r.completion === 'full' && !(m.today.readiness && m.today.readiness.level === 'red') && !(redPain(r))) { mem.walkDone += 1; }
    }
    if (!runs || !runs.length) mem.walkDone = walkDone0;        // still away: the step back counts from the real return
    if (mem.walkDone >= 26 && s && ['easy', 'long'].includes(s.type) && runs) mem.longestAfterWalk = 1;
  }
  return { st, trace, mem };
}
const follow = ({ s, today, o }) => (s ? runOf(s, today, o) : null);
const weekly = trace => { const by = new Map(); trace.forEach(t => by.set(t.k, t.tuneUp ? Object.assign({}, t, { kind: 'tuneUp' }) : t)); return Array.from(by.values()); };

const STD = { t5: 1500, km: 40, longest: 14, days: [1, 3, 5, 6], goal: 'half', raceDate: '2027-03-28' };


module.exports = { P, Fit, CREATED, STD, live, runOf, makeState, follow, rng, weekly, screening, addDays, between, monday, weekday, clone };
