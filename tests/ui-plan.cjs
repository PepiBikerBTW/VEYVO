// Electron UI test: the 0.6 plan generator end to end (docs/plan-engine.md, spec §5 WP-E).
//   electron tests/ui-plan.cjs            (npm run test:ui runs it with the repo's Electron)
//   <linux electron> --ozone-platform=headless --no-sandbox tests/ui-plan.cjs
// Covers: fresh onboarding (half marathon on 11. 4. 2027, Tue/Thu/Sat/Sun) -> plan setup (runner,
// 40 km, longest 14 km, no race, health questions all "Ne", time trial on Sun 29. 11.) -> plan
// active and waiting for the test; one "Ano" in the health questions -> talk test only, doctor note,
// no all-out session (Undo restores); the test logged from the plan (prefill test5k + planSessionId)
// -> "Nová tempa k potvrzení" -> paces accepted on the plan page (T 5:17, the easy zone, half
// 1:55:29–2:03:11), Undo removes them, accepted again; the plan session to the watch (FIT bytes
// through saveFile, Apple .workout bytes); readiness on a key-session day (recovery 2/5 -> shorter
// main set, ill -> easy run, one set of choice buttons); run feedback (Těžší / Celý); Settings goal
// change -> "Vytvořit nový plán?" -> plan setup (cancel keeps the old plan with the "předchozí cíl"
// note, then a new 10 km plan); a 0.5 (v2) seed -> v3, the "Vytvořit plán" card, totals unchanged;
// English plan page and plan setup without Czech; 1120×720 and 412×915 without sideways scroll and
// with 44 px targets; no console errors. The 0.6 review scenarios are tests/ui-plan-review.cjs.
'use strict';
const { run } = require('./ui-harness.cjs');

const CZECH = /[ěščřžůťďňĚŠČŘŽŮŤĎŇáíéýúÁÍÉÝÚ]|(?:\b(?:běh|týden|dnes|zítra|neděle|úterý|cíl|plán|tempo na)\b)/i;
const USER_TEXT = ['Pepa', 'Jana', 'Čeština'];
const strip = text => USER_TEXT.reduce((s, u) => s.split(u).join(''), text);

run('VEYVO UI: plan generator end to end (onboarding, plan setup, test, paces, readiness, watch, goal change)', async t => {
  async function dayTo(today, hash) {
    await t.dayTo(today, hash || 'plan');
    t.equal(await t.js('VeyvoUI.app.today()'), today, 'the app runs on ' + today);
  }
  const czechIn = text => { const s = strip(text); const hit = s.match(CZECH); return hit ? s.slice(Math.max(0, hit.index - 40), hit.index + 40).replace(/\s+/g, ' ') : null; };

  // ------------------------------------------------------------ 1. onboarding -> plan setup -> plan
  await t.js("T.wait(() => document.querySelector('dialog[open] [data-key=\"onb-acc-create\"]'), 3000, 'onboarding opens on first launch')");
  await t.exec(`
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-name"]'), 3000, 'goal step');
    T.input('dialog[open] [data-key="onb-name"]', 'Jana');
    T.click('dialog[open] [data-key="onb-dist:21.1"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-race-date"]'), 3000, 'race date field');
    T.input('dialog[open] [data-key="onb-race-date"]', '2027-04-11');
    T.input('dialog[open] [data-key="onb-target"]', '2:00:00');
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-days:3"]'), 3000, 'days step');
    for (const d of [0, 1, 2, 3, 4, 5, 6]) {
      const want = [1, 3, 5, 6].includes(d);
      const b = T.need('dialog[open] [data-key="onb-days:' + d + '"]');
      if ((b.getAttribute('aria-pressed') === 'true') !== want) b.click();
    }
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-opt-log"]'), 3000, 'start step');
    T.click('dialog[open] [data-key="onb-next"]');`);
  const profile = await t.js("T.wait(() => T.state().profile.onboarded && T.state().profile, 3000, 'profile saved')");
  t.equal([profile.goalType, profile.goalDistanceKm, profile.raceDate, profile.days], ['race', 21.1, '2027-04-11', [1, 3, 5, 6]], 'onboarding saved the half marathon on 11. 4. 2027, út/čt/so/ne');
  // the guide hands over to plan setup by itself
  await t.js("T.wait(() => document.querySelector('dialog[open] [data-key=\"ps-level:yes\"]'), 4000, 'plan setup opens after onboarding')");
  t.equal(await t.js("T.text('dialog[open] .dlg-title')"), 'Tvoje běhání', 'plan setup starts with "Tvoje běhání" (the goal is known)');
  await t.exec(`
    T.click('dialog[open] [data-key="ps-level:yes"]');
    T.input('dialog[open] [data-key="ps-weekly"]', '40');
    T.input('dialog[open] [data-key="ps-longest"]', '14');
    T.click('dialog[open] [data-key="ps-hours:lt5"]');
    T.click('dialog[open] [data-key="ps-injury:no"]');
    await T.sleep(60);
    T.click('dialog[open] [data-key="ps-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="ps-race-none"]'), 3000, 'recent race step');
    T.click('dialog[open] [data-key="ps-race-none"]');
    T.click('dialog[open] [data-key="ps-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key^="ps-scr:"]'), 3000, 'health step');`);
  t.equal(await t.js("T.$$('dialog[open] .ps-screen-q').length"), 7, 'the health step asks 7 questions');
  await t.exec(`
    for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) b.click();
    await T.sleep(60);
    T.click('dialog[open] [data-key="ps-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="ps-test-day:2026-11-29"]'), 3000, 'first session step');`);
  const first = await t.exec(`return { kinds: T.$$('dialog[open] [data-key^="ps-test-kind:"]').map(b => b.dataset.value), text: T.text(T.dialog()),
    days: T.$$('dialog[open] [data-key^="ps-test-day:"]').map(b => b.dataset.key.slice(12)) };`);
  t.equal(first.kinds, ['timeTrial', 'talkTest'], 'cleared health questions: time trial (or a talk test)');
  t.match(first.text, /5 km naplno/, 'the time trial is explained');
  t.equal([first.days[0], first.days[first.days.length - 1]], ['2026-11-28', '2026-12-06'], 'test days from tomorrow to the Sunday of plan week 1');
  await t.exec(`
    T.click('dialog[open] [data-key="ps-test-day:2026-11-29"]');
    T.click('dialog[open] [data-key="ps-next"]');
    await T.wait(() => /Shrnutí/.test(T.text('dialog[open] .dlg-title')) && T.$('dialog[open] .ps-sum, dialog[open] [class*="ps-sum"]'), 4000, 'summary');`);
  const summary = await t.js("T.text(T.dialog())");
  t.match(summary, /19\s*týdnů/, 'summary: 19 weeks to the race');
  t.ok(!/±/.test(summary), 'no "±" in the summary');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.dialogs() === 0 && T.state().training.plan, 4000, 'plan created');`);
  const created = await t.exec(`const s = T.state(), d = T.derived();
    return { status: s.training.plan.status, test: s.training.plan.test, weeks: s.training.plan.weeks.length, start: s.training.plan.startDate,
      mat: d.plan.status, screening: s.training.safety.screening && s.training.safety.screening.cleared, intake: s.training.intake.weeklyKm,
      check: d.planCheck && d.planCheck.violations, week1: d.plan.weeks[0].targetKm, toast: T.toast() };`);
  t.equal([created.status, created.mat, created.test, created.weeks, created.start], ['active', 'awaitingTest', { kind: 'timeTrial', sessionId: 'plan-2026-11-29' }, 19, '2026-11-30'],
    'the plan is active, waiting for the time trial on Sun 29. 11.');
  t.equal([created.screening, created.intake], [true, 40], 'health answers and the 40 km intake stored');
  t.equal(created.check, [], 'the planner guard finds no rule violation');
  t.ok(created.week1 >= 36, 'week 1 keeps the 40 km base (target ' + created.week1 + ' km)');
  t.match(created.toast, /Plán je připravený.*Vrátit/, 'a toast confirms the plan, with Undo');
  await t.js("T.go('plan')");
  const page = await t.exec(`return { test: T.text('.plan-next'), badge: T.text('[data-slot="next-badge"]') };`);
  t.match(page.test, /Kontrolní test 5 km/, 'the plan page shows the test card');
  t.match(page.test, /Rozklus, 5\s?km naplno, výklus/, 'with the test instructions (no minutes: the step list has them)');
  t.match(page.badge, /ne 29\. 11\./, 'the nav badge reads "ne 29. 11." (' + page.badge + ')');
  const planA = await t.js('T.state().training.plan.id');

  // ------------------------------------------------------------ 2. one "Ano" in the health questions
  await t.exec(`VeyvoUI.app.dialogs.open('planSetup', { reason: 'regenerate' });
    await T.wait(() => document.querySelector('dialog[open] [data-key="ps-next"]'), 3000, 'plan setup (regenerate)');`);
  for (let i = 0; i < 8; i++) {
    const at = await t.exec(`return T.$('dialog[open] [data-key^="ps-scr:"]') ? 'health' : T.$('dialog[open] [data-key^="ps-test-day:"], dialog[open] .ps-test') ? 'first' : 'other';`);
    if (at !== 'other') break;
    await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.sleep(120);`);
  }
  t.ok(await t.js("!!T.$('dialog[open] [data-key^=\"ps-scr:\"]')"), '"Přepočítat znovu" always asks the health questions');
  await t.exec(`T.click('dialog[open] [data-key="ps-scr:boneJoint:yes"]'); await T.sleep(80);`);
  t.match(await t.js('T.text(T.dialog())'), /poraď se s lékařem/, 'a "yes" shows the doctor callout at once');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.$('dialog[open] .ps-test'), 3000, 'first session step');`);
  const talk = await t.exec(`return { kinds: T.$$('dialog[open] [data-key^="ps-test-kind:"]').length, text: T.text(T.dialog()) };`);
  t.equal(talk.kinds, 0, 'no time trial option after a "yes"');
  t.match(talk.text, /Test 20 min konverzačně|20 min tak, aby šlo mluvit/, 'the talk test is scheduled instead');
  t.match(talk.text, /poraď se s lékařem/, 'the doctor callout stays visible');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => /Shrnutí/.test(T.text('dialog[open] .dlg-title')), 3000, 'summary');
    T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.dialogs() === 0, 4000, 'plan regenerated');`);
  const talkPlan = await t.exec(`const s = T.state(), d = T.derived();
    const all = (d.plan.pre ? d.plan.pre.days : []).concat(...d.plan.weeks.map(w => w.days)).filter(x => x.session).map(x => x.session.type);
    return { test: s.training.plan.test.kind, cleared: s.training.safety.screening.cleared, timeTrials: all.filter(x => x === 'timeTrial').length,
      tuneUps: all.filter(x => x === 'tuneUp').length, history: s.training.history.length, check: d.planCheck.violations };`);
  t.equal([talkPlan.test, talkPlan.cleared, talkPlan.timeTrials, talkPlan.tuneUps], ['talkTest', false, 0, 0], 'the new plan: talk test, no time trial and no tune-up race anywhere');
  t.equal([talkPlan.history, talkPlan.check], [1, []], 'the previous plan is archived; no rule violation');
  await t.exec(`await T.toastAction(); await T.wait(() => T.state().training.plan.id === ${JSON.stringify(planA)}, 3000, 'undo');`);
  t.equal(await t.js('[T.state().training.plan.test.kind, T.state().training.safety.screening.cleared, T.state().training.history.length]'), ['timeTrial', true, 0],
    'Undo restores the time-trial plan and the cleared answers');

  // ------------------------------------------------------------ 3. the test day: log the time trial from the plan
  await dayTo('2026-11-29');
  t.match(await t.js("T.text('.plan-next')"), /Dnes[\s\S]*Kontrolní test 5 km/, 'Sunday: today\'s card is the time trial');
  await t.exec(`T.click('[data-key="plan-next-log"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="rd-time"]'), 3000, 'run dialog');`);
  const prefill = await t.exec(`return { type: (T.$('dialog[open] [data-key^="rd-type:"][aria-checked="true"]') || { dataset: {} }).dataset.value, distance: T.need('dialog[open] [data-key="rd-distance"]').value,
    date: (T.$('dialog[open] [data-key="rd-date"]') || {}).value };`);
  t.equal([prefill.type, prefill.distance, prefill.date], ['test5k', '5,0', '2026-11-29'], 'the run dialog is prefilled: Test 5 km, 5 km, today');
  await t.exec(`
    T.input('dialog[open] [data-key="rd-time"]', '25:00');
    const e = T.$('dialog[open] [data-key="rd-effort:10"]'); if (e) e.click();
    const all = T.$('dialog[open] [data-key="rd-allout:yes"]'); if (all) all.click();
    await T.sleep(80);
    T.click('dialog[open] [data-key="rd-save"]');
    await T.wait(() => T.state().runHistory.length === 1, 3000, 'test saved');
    await T.wait(() => /Nová tempa k potvrzení/.test(T.text(T.dialog())), 3000, 'proposal in the result view');`);
  const testRun = await t.js('T.state().runHistory[0]');
  t.equal([testRun.type, testRun.distance, testRun.movingSeconds, testRun.planSessionId], ['test5k', 5, 1500, 'plan-2026-11-29'], 'the test run is linked to the plan session');
  t.ok(true, 'the result view says "Nová tempa k potvrzení"');
  await t.exec(`T.click('dialog[open] [data-key="rd-prop-open"]'); await T.wait(() => T.dialogs() === 0 && VeyvoUI.app.page() === 'plan', 3000, 'to the plan page');
    await T.wait(() => T.$('[data-key^="plan-prop-accept:"]'), 3000, 'proposal on the plan page');`);
  const prop = await t.exec(`const b = T.$('[data-key^="plan-prop-accept:"]'); return { key: b.dataset.key, aria: b.getAttribute('aria-label'), card: T.text(b.closest('section, article, .card')) };`);
  t.match(prop.card, /38,3/, 'the proposal names the score 38,3 (' + prop.card.slice(0, 120) + ')');
  t.ok(!!prop.aria, 'the accept button has an aria-label');
  t.equal(await t.js("T.derived().plan.status"), 'awaitingTest', 'paces wait for the confirmation');
  await t.exec(`T.click('[data-key^="plan-prop-accept:"]'); await T.wait(() => T.state().training.fitness.length === 1, 3000, 'accepted');
    await T.wait(() => T.$('[data-key="plan-paces-title"]') || /Tempa/.test(T.pageText()), 3000, 'paces card'); await T.sleep(150);`);
  const paces = await t.js("T.text(T.$('[data-key=\"plan-paces-title\"]') ? T.$('[data-key=\"plan-paces-title\"]').closest('section, article') : '#main')");
  t.match(paces, /5:17\s*\/km/, 'paces card: T 5:17 /km');
  const easyPace = await t.js("(z => VeyvoFormat.pace(z.easy.fast) + '–' + VeyvoFormat.pace(z.easy.slow))(T.derived().fitness.zones)");
  t.ok(paces.includes(easyPace) && /^6:\d\d–[67]:\d\d$/.test(easyPace), 'paces card: E ' + easyPace + ' /km, the easy zone of the score');
  t.match(await t.js('T.pageText()'), /1:55:29–2:03:11/, 'the half prediction: likely 1:55:29–2:03:11');
  t.equal(await t.js("[T.derived().plan.status, T.state().training.fitness[0].score, T.state().training.fitness[0].source]"), ['active', 38.31, 'initial'], 'the plan is active with the initial score 38,31');
  await t.exec(`await T.toastAction(); await T.wait(() => T.state().training.fitness.length === 0, 3000, 'undo');`);
  t.equal(await t.js("[T.state().training.fitness.length, T.derived().plan.status]"), [0, 'awaitingTest'], 'Undo removes the fitness entry again');
  await t.exec(`await T.wait(() => T.$('[data-key^="plan-prop-accept:"]'), 3000, 'proposal back'); T.click('[data-key^="plan-prop-accept:"]');
    await T.wait(() => T.state().training.fitness.length === 1, 3000, 'accepted again');`);

  // ------------------------------------------------------------ 4. a plan session to the watch
  await dayTo('2026-12-01');
  const tue = await t.exec(`const d = T.derived(), x = d.plan.today; return x && { type: x.type, key: x.key, name: x.workout.name, source: d.nextSession.source, id: x.workout.id,
    check: d.planCheck.violations, reps: x.workout.steps.filter(st => st.kind === 'repeat').map(st => st.count) };`);
  t.equal([tue.key, tue.source, tue.id, tue.check], [true, 'plan', 'plan-2026-12-01', []], 'Tuesday 1. 12. is a key session (' + tue.name + '), no rule violation');
  t.ipc.reset('file-save');
  await t.exec(`T.click('[data-key="plan-next-watch"]'); await T.wait(() => T.$('dialog[open] [data-key="ws-brand-garmin"]'), 3000, 'workout sheet');
    T.click('dialog[open] [data-key="ws-brand-garmin"]'); await T.wait(() => T.$('dialog[open] [data-key="ws-save-fit"]'), 3000);
    T.click('dialog[open] [data-key="ws-save-fit"]'); await T.wait(() => T.state().exportLog.some(e => e.format === 'fit'), 3000, 'fit export logged');`);
  const fit = Buffer.from(t.ipc.calls['file-save'][0][0].data);
  t.ok(/\.fit$/.test(t.ipc.calls['file-save'][0][0].name) && fit.toString('ascii', 8, 12) === '.FIT' && fit.readUInt32LE(4) === fit.length - 16, 'FIT bytes of the plan session (' + fit.length + ' bytes)');
  t.ipc.reset('file-save');
  await t.exec(`T.click('dialog[open] [data-key="ws-brand-apple"]'); await T.wait(() => T.$('dialog[open] [data-key="ws-save-apple"]'), 3000);
    T.click('dialog[open] [data-key="ws-save-apple"]'); await T.wait(() => T.state().exportLog.some(e => e.format === 'apple'), 3000, 'apple export logged');`);
  const apple = Buffer.from(t.ipc.calls['file-save'][0][0].data);
  t.ok(/\.workout$/.test(t.ipc.calls['file-save'][0][0].name) && apple.includes(Buffer.from(tue.name.slice(0, 6), 'utf8')), 'Apple .workout bytes of the plan session (' + apple.length + ' bytes)');
  await t.js('T.closeDialogs()');

  // ------------------------------------------------------------ 5. readiness on the key-session day
  const READY = '.plan-next [data-key^="plan-ready-in-choice:"], .plan-next [data-key="plan-ready-move"], .plan-next [data-key="plan-ready-easy"], .plan-next [data-key="plan-ready-rest"]';
  const ready = () => t.exec(`const d = T.derived(); return { level: d.readinessToday && d.readinessToday.level, text: T.text('.plan-next'), buttons: T.$$(${JSON.stringify(READY)}).map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
    type: d.plan.today && d.plan.today.type, load: d.plan.today && d.plan.today.loadAU, reps: d.plan.today ? d.plan.today.workout.steps.filter(st => st.kind === 'repeat').map(st => st.count) : [] };`);
  const before = await ready();
  await t.exec(`T.click('[data-key="plan-ready-in-readiness:2"]'); await T.wait(() => (T.state().recoveryLogs.find(l => l.date === '2026-12-01') || {}).readiness === 2, 4000, 'readiness saved');
    await T.wait(() => /Zkrať hlavní část/.test(T.text('.plan-next')), 3000, 'yellow verdict'); await T.sleep(100);`);
  const yellow = await ready();
  t.equal([yellow.level, yellow.buttons], ['yellow', ['Zkrátit']], 'recovery 2/5: yellow, one set of choices (Wednesday is under 48 h from the Thursday tempo, so moving is not offered)');
  t.ok(yellow.load < before.load && yellow.reps.reduce((a, b) => a + b, 0) < before.reps.reduce((a, b) => a + b, 0), 'the main set is shorter: repeats ' + before.reps + ' -> ' + yellow.reps + ', load ' + before.load + ' -> ' + yellow.load);
  await t.exec(`T.click('[data-key="plan-ready-in-ill:yes"]'); await T.wait(() => (T.state().recoveryLogs.find(l => l.date === '2026-12-01') || {}).ill === true, 4000, 'ill saved');
    await T.wait(() => /Dnes odpočinek/.test(T.text('.plan-next')), 3000, 'rest card'); await T.sleep(100);`);
  const red = await ready();
  t.equal([red.level, red.type, red.buttons], ['red', null, []], 'ill: red, rest today, no session and nothing to choose');
  t.match(await t.js("T.text('[data-page=\"plan\"] .ps-health')"), /\S/, 'a note says why');
  t.equal(await t.js("(T.derived().nextSession || { date: '9' }).date > '2026-12-01'"), true, 'nothing is offered for today, neither on Home nor in the navigation');
  await t.exec(`T.click('[data-key="plan-ready-in-ill:no"]'); T.click('[data-key="plan-ready-in-readiness:5"]');
    await T.wait(() => { const l = T.state().recoveryLogs.find(x => x.date === '2026-12-01') || {}; return l.ill === false && l.readiness === 5; }, 4000, 'well again'); await T.sleep(100);`);
  const green = await ready();
  t.equal([green.level, green.type, green.buttons.length], ['green', before.type, 0], 'well again: green, the planned session is back, no choice needed');

  // ------------------------------------------------------------ 6. run feedback
  await t.exec(`T.click('[data-key="plan-next-log"]'); await T.wait(() => T.$('dialog[open] [data-key="rd-feel:harder"]'), 3000, 'run dialog with feedback');
    T.input('dialog[open] [data-key="rd-time"]', '58:00'); T.click('dialog[open] [data-key="rd-effort:8"]');
    T.click('dialog[open] [data-key="rd-feel:harder"]'); T.click('dialog[open] [data-key="rd-completion:full"]'); await T.sleep(60);
    T.click('dialog[open] [data-key="rd-save"]'); await T.wait(() => T.state().runHistory.length === 2, 3000, 'run saved'); await T.sleep(200);`);
  const fb = await t.exec("const r = T.state().runHistory.find(x => x.planSessionId === 'plan-2026-12-01'); return [r && r.feel, r && r.completion, r && r.effort, T.text(T.dialog())];");
  t.equal(fb.slice(0, 3), ['harder', 'full', 8], 'feedback saved with the run (Těžší, Celý, úsilí 8)');
  t.match(fb[3], /Těžší než plán/, 'the result view classifies the run');
  await t.js('T.closeDialogs()');
  t.equal(await t.js("T.derived().plan.weeks[0].days.find(x => x.date === '2026-12-01').status"), 'harder', 'the week board marks the day "Těžší"');

  // ------------------------------------------------------------ 7. Settings: goal change -> new plan
  const oldPlan = await t.js('T.state().training.plan.id');
  await t.exec(`VeyvoUI.app.dialogs.open('settings', { section: 'profile' }); await T.wait(() => T.$('dialog[open] [data-key="set-dist:10"]'), 3000, 'settings');
    T.click('dialog[open] [data-key="set-dist:10"]'); await T.sleep(60); T.input('dialog[open] [data-key="set-target"]', '50:00'); T.click('dialog[open] [data-key="set-save"]');
    await T.wait(() => T.$('dialog.dlg-confirm[open]'), 3000, 'confirm');`);
  t.match(await t.js("T.text('dialog.dlg-confirm[open]')"), /Cíl se změnil\. Vytvořit nový plán\?/, 'Settings asks "Cíl se změnil. Vytvořit nový plán?"');
  await t.exec(`T.click('dialog.dlg-confirm[open] .btn-primary'); await T.wait(() => T.$('dialog[open] [data-key="ps-next"]'), 4000, 'plan setup after yes');`);
  t.ok(true, '"yes" opens plan setup');
  await t.exec(`await T.closeDialogs(); await T.go('plan');`);
  t.equal(await t.js('[T.state().profile.goalDistanceKm, T.state().training.plan.id]'), [10, oldPlan], 'cancelling keeps the new goal in the profile and the old plan');
  t.match(await t.js('T.pageText()'), /Plán je pro předchozí cíl/, 'the plan page says the plan is for the previous goal');
  await t.exec(`VeyvoUI.app.dialogs.open('planSetup', { reason: 'regenerate' }); await T.wait(() => T.$('dialog[open] [data-key="ps-next"]'), 3000, 'plan setup');`);
  for (let i = 0; i < 8; i++) {
    const done = await t.exec(`
      if (/Shrnutí/.test(T.text('dialog[open] .dlg-title'))) return true;
      for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) T.need('[data-key="' + b.dataset.key + '"]').click();
      await T.sleep(60); T.click('dialog[open] [data-key="ps-next"]'); await T.sleep(150); return false;`);
    if (done) break;
  }
  t.match(await t.js('T.text(T.dialog())'), /Shrnutí/, 'plan setup reaches the summary');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.dialogs() === 0 && T.state().training.plan.id !== ${JSON.stringify(oldPlan)}, 4000, 'new plan');`);
  const ten = await t.exec(`const s = T.state(), d = T.derived(); return { meters: s.training.plan.goal.meters, test: s.training.plan.test, hist: s.training.history.map(h => h.id), check: d.planCheck.violations, status: d.plan.status };`);
  t.equal([ten.meters, ten.test, ten.hist, ten.check], [10000, null, [oldPlan], []], 'the new 10 km plan needs no test (the time trial anchors it); the half plan is archived');
  t.equal(ten.status, 'active', 'and it is active at once');
  await t.js("T.go('plan')");
  t.ok(!/Plán je pro předchozí cíl/.test(await t.js('T.pageText()')), 'the "předchozí cíl" note is gone');

  // ------------------------------------------------------------ 8. English, both layouts
  const planState = await t.js("JSON.stringify(T.state())");
  await t.seed({ 'veyvo-state': t.plans.halfRunner }, 'plan');
  await dayTo('2026-12-01');
  const SMALL = scope => `T.$$('${scope} button, ${scope} a[href], ${scope} input, ${scope} select, ${scope} [role="radio"]').filter(T.visible).filter(el => {
      const r = el.getBoundingClientRect(), wrap = el.closest('.stepper, label'), hit = el.matches('.btn-link') ? parseFloat(getComputedStyle(el, '::after').height) || 0 : 0;
      return r.width > 2 && Math.max(r.height, hit, wrap ? wrap.getBoundingClientRect().height : 0) < 43.5 && !el.closest('.vchart');
    }).slice(0, 4).map(el => (el.dataset.key || el.className || el.tagName) + ':' + Math.round(el.getBoundingClientRect().height))`;
  const fits = scope => t.exec(`const root = T.need('${scope}');
    const inScroller = el => { for (let up = el.parentElement; up && up !== root; up = up.parentElement) if (/auto|scroll|hidden/.test(getComputedStyle(up).overflowX)) return true; return false; };
    const wide = T.$$('*', root).filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > innerWidth + 1 && !inScroller(el); });
    return { sideways: document.documentElement.scrollWidth > innerWidth || T.need('#main').scrollWidth > T.need('#main').clientWidth + 1,
      wide: wide.slice(0, 3).map(el => String(el.className && el.className.baseVal === undefined ? el.className : el.tagName)), small: innerWidth <= 760 ? ${SMALL(scope)} : [] };`);
  for (const [w, hgt] of [[1120, 720], [412, 915]]) {
    await t.setSize(w, hgt);
    for (const lang of ['cs', 'en']) {
      await t.exec(`VeyvoUI.app.setLanguage('${lang}'); await T.go('plan'); await T.sleep(200);`);
      const m = await fits('#main');
      t.ok(!m.sideways && !m.wide.length, `plan page ${lang} at ${w}×${hgt}: no sideways scroll` + (m.wide.length ? ' (' + m.wide.join(', ') + ')' : ''));
      t.equal(m.small, [], `plan page ${lang} at ${w}×${hgt}: phone controls at least 44 px tall`);
      if (lang === 'en') {
        // every collapsible week open, so the whole plan is read
        await t.exec("T.$$('#main details').forEach(x => { x.open = true; }); await T.sleep(80);");
        t.equal(czechIn(await t.js("document.querySelector('#app').innerText")), null, 'English plan page without Czech');
      }
      await t.exec("VeyvoUI.app.dialogs.open('planSetup', { reason: 'regenerate' }); await T.wait(() => T.$('dialog[open] [data-key=\"ps-next\"]'), 3000, 'plan setup'); await T.settled();");
      let steps = 0;
      for (; steps < 8; steps++) {
        const title = await t.js("T.text('dialog[open] .dlg-title')");
        const f = await fits('dialog[open]');
        t.ok(!f.sideways && !f.wide.length, `plan setup "${title}" ${lang} at ${w}×${hgt}: fits` + (f.wide.length ? ' (' + f.wide.join(', ') + ')' : ''));
        t.equal(f.small, [], `plan setup "${title}" ${lang} at ${w}×${hgt}: phone controls at least 44 px tall`);
        if (lang === 'en') t.equal(czechIn(await t.js('T.dialog().innerText')), null, `plan setup "${title}" in English without Czech`);
        if (/Shrnutí|Summary/.test(title)) break;
        await t.exec(`for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) T.need('[data-key="' + b.dataset.key + '"]').click();
          await T.sleep(60); T.click('dialog[open] [data-key="ps-next"]'); await T.sleep(200);`);
      }
      t.ok(steps < 8, `plan setup ${lang} at ${w}×${hgt} reaches the summary`);
      await t.js('T.closeDialogs()');
    }
  }
  t.ok(planState.length > 1000, 'the end-to-end state was real');
  await t.setSize(1480, 940);

  // ------------------------------------------------------------ 9. a 0.5 (v2) profile
  await t.seed({ 'veyvo-state': t.ownerState() }, 'plan');
  const v2 = await t.exec(`const s = T.state(), d = T.derived(); return { schema: s.schemaVersion, plan: s.training.plan, n: s.runHistory.length, km: Math.round(d.totals.distanceKm * 10) / 10,
    secs: d.totals.movingSeconds, best: d.goal.best, cta: T.text('[data-key="plan-cta"]'), source: d.nextSession.source };`);
  const seed = t.ownerState().runHistory;
  t.equal([v2.schema, v2.plan, v2.n], [3, null, seed.length], 'a 0.5 profile migrates to schema 3 with every run and no plan');
  t.equal([v2.km, v2.secs, v2.best], [Math.round(seed.reduce((a, r) => a + r.distance, 0) * 10) / 10, seed.reduce((a, r) => a + r.movingSeconds, 0), 1262], 'totals and the best 5 km are unchanged');
  t.match(v2.cta, /Vytvořit plán/, 'the plan page offers "Vytvořit plán"');
  t.equal(v2.source, 'engine', 'without a plan the 0.5 suggestion stays');

  // ------------------------------------------------------------ 10. the owner's first days on a phone (0.9.2 UX review)
  // Kondice, three days a week, a plan made on Sun 29. 11. with its 5 km test on Tue 1. 12.; an 8 km run logged that day.
  await t.setSize(400, 860);
  await t.exec("VeyvoUI.app.setLanguage('cs');");
  await t.dayTo('2026-11-29');
  await t.seed({}, 'home');
  await t.exec(`await T.wait(() => document.querySelector('dialog[open] [data-key="onb-next"]'), 3000, 'onboarding');
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-name"]'), 3000, 'goal step');
    T.input('dialog[open] [data-key="onb-name"]', 'Pepa');
    T.click('dialog[open] [data-key="onb-dist:fitness"]'); await T.sleep(60);
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-days:3"]'), 3000, 'days step');
    for (const d of [0, 1, 2, 3, 4, 5, 6]) { const want = [1, 3, 5].includes(d); const b = T.need('dialog[open] [data-key="onb-days:' + d + '"]'); if ((b.getAttribute('aria-pressed') === 'true') !== want) b.click(); }
    T.click('dialog[open] [data-key="onb-next"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="onb-opt-log"]'), 3000, 'start step');
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="ps-level:yes"]'), 4000, 'plan setup');
    T.click('dialog[open] [data-key="ps-level:yes"]'); T.input('dialog[open] [data-key="ps-weekly"]', '24');
    T.click('dialog[open] [data-key="ps-hours:lt5"]'); T.click('dialog[open] [data-key="ps-injury:no"]'); await T.sleep(60);
    for (let i = 0; i < 8 && T.dialogs(); i++) {
      if (T.$('dialog[open] [data-key="ps-race-none"]')) T.click('dialog[open] [data-key="ps-race-none"]');
      for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) b.click();
      const day = T.$('dialog[open] [data-key="ps-test-day:2026-12-01"]'); if (day) day.click();
      await T.sleep(80); T.click('dialog[open] [data-key="ps-next"]'); await T.sleep(300);
    }
    await T.wait(() => T.dialogs() === 0 && T.state().training.plan, 4000, 'owner plan created');
    T.click('[data-action="log-run"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="rd-distance"]'), 3000, 'run dialog');
    T.input('dialog[open] [data-key="rd-distance"]', '8'); T.input('dialog[open] [data-key="rd-time"]', '35:00'); T.input('dialog[open] [data-key="rd-hr-avg"]', '145'); await T.sleep(100);
    T.click('dialog[open] [data-key="rd-save"]'); await T.wait(() => T.state().runHistory.length === 1, 3000, 'run saved'); await T.sleep(200);
    T.closeDialogs();`);
  t.equal(await t.js('[T.state().training.plan.createdAt, T.state().training.plan.test.sessionId]'), ['2026-11-29', 'plan-2026-12-01'], 'owner: plan made today, test on Tue 1. 12.');
  for (const lang of ['cs', 'en']) {
    await t.exec(`VeyvoUI.app.setLanguage('${lang}'); await T.go('home'); await T.sleep(200);`);
    const week = await t.js("T.text('.home-week')");
    t.ok(!/Bez záznamu|Not logged/.test(week), `Home week (${lang}): the days before the app knew anything are not "not logged" (${week.slice(0, 120)})`);
    await t.exec("await T.go('plan'); await T.sleep(200);");
    const board = await t.js("T.text('.plan-week, .plan-days, #main')");
    t.ok(!/Bez záznamu|Not logged/.test(board), `Plan week (${lang}): no "not logged" before the plan and the first run`);
  }

  // test day: the goal card points to the plan's own test; the run form names the test once
  await t.dayTo('2026-12-01', 'home');
  for (const lang of ['cs', 'en']) {
    await t.exec(`VeyvoUI.app.setLanguage('${lang}'); await T.go('home'); await T.sleep(200);`);
    const g = await t.exec("return { text: T.text('.home-goal'), plan: !!T.$('[data-key=\"home-goal-plan\"]'), log: !!T.$('[data-key=\"home-goal-log\"]'), reasons: (T.derived().testAdvice || {}).reasons || [] };");
    t.ok(g.reasons.includes('planTest'), `test day (${lang}): the plan has its own test pending`);
    t.ok(!/není vhodná chvíle|not the right moment/.test(g.text), `goal card (${lang}): never "not the right moment" next to the plan's test`);
    t.match(g.text, lang === 'cs' ? /testem naplno, který máš v\splánu dnes/ : /Your plan measures it with an all-out test today/, `goal card (${lang}): points to today's plan test`);
    t.match(g.text, lang === 'cs' ? /Kondice\s·\stest na 5\skm/ : /Get fitter\s·\s5\skm test/, `goal card (${lang}): a fitness goal is not "5 km, no target time"`);
    t.equal([g.plan, g.log], [true, false], `goal card (${lang}): "Open plan" instead of "Log a run"`);
    if (lang === 'en') t.equal(czechIn(g.text), null, 'English goal card without Czech');
  }
  await t.exec("VeyvoUI.app.setLanguage('cs'); await T.go('home'); await T.sleep(150);");
  await t.exec(`T.click('[data-key="home-next-log"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="rd-distance"]'), 3000, 'test run dialog');`);
  const note = await t.js("T.text('dialog[open] .rd-plan-note')");
  t.match(note, /Předvyplněno podle plánu: Kontrolní test 5\skm\./, 'the run form names the plan session (' + note + ')');
  t.ok(!/5\skm\s5\skm/.test(note), 'and never "test 5 km 5 km"');
  await t.exec(`T.input('dialog[open] [data-key="rd-distance"]', '5'); T.input('dialog[open] [data-key="rd-time"]', '20:45'); T.input('dialog[open] [data-key="rd-hr-avg"]', '172'); await T.sleep(100);
    const e = T.$('dialog[open] [data-key="rd-effort:10"]'); if (e) e.click(); await T.sleep(60);
    T.click('dialog[open] [data-key="rd-save"]'); await T.wait(() => T.state().runHistory.length === 2, 3000, 'test saved'); await T.sleep(300);
    T.closeDialogs(); await T.go('home'); await T.sleep(200);`);
  const chip = await t.js("T.text('.home-goal-chip')");
  t.ok(!/1\.\s?12\./.test(chip), 'after the test the chip no longer names it as the next one (' + chip + ')');

  // paces confirmed: the library captions are computed from the numbers, and a fast day shows its target on Home
  await t.exec("await T.go('plan'); await T.sleep(200); const b = T.$('[data-key^=\"plan-prop-accept\"]'); if (b) { b.click(); await T.sleep(500); }");
  t.ok(await t.js('!!(T.derived().paces && T.derived().paces.basis.source === "fitness")'), 'the test result is accepted: paces from fitness');
  const lib = await t.exec(`return T.$$('.plan-tpl').map(x => ({ id: x.dataset.tpl, basis: T.text(x.querySelector('.plan-basis') || x) }));`);
  const rep400 = lib.find(x => x.id === 'intervals400');
  t.ok(rep400 && /z tvé formy \(5\skm za/.test(rep400.basis) && /s\/km rychleji/.test(rep400.basis), '400 m caption: from the fitness 5 km, faster (' + (rep400 && rep400.basis) + ')');
  t.ok(!lib.some(x => /o 3–10 s\/km|nejvýš o 5 s\/km pomaleji|o 8–15 s\/km/.test(x.basis)), 'no fixed offsets left in the library captions');
  const fast = await t.exec(`const d = T.derived(), F = VeyvoPlanner.SESSION_TYPES;
    for (const w of d.plan.weeks) for (const day of w.days) {
      const s = day.session; if (!s || day.date <= '2026-12-01' || F[s.type].family !== 'quality') continue;
      let pace = null; const visit = x => { if (!pace && x.intensity === 'active' && x.target && x.target.type === 'pace') pace = x.target; };
      s.workout.steps.forEach(x => x.kind === 'repeat' ? x.steps.forEach(visit) : visit(x));
      if (pace) return { date: day.date, fast: pace.fastSecPerKm, slow: pace.slowSecPerKm, desc: s.workout.description, steps: s.workout.steps };
    }
    return null;`);
  t.ok(fast, 'the plan has a fast session with a pace target');
  if (fast) {
    const mm = sec => Math.floor(sec / 60) + ':' + String(Math.round(sec % 60)).padStart(2, '0');
    const wu = Math.round(fast.steps[0].duration.seconds / 60), cd = Math.round(fast.steps[fast.steps.length - 1].duration.seconds / 60);
    t.ok(fast.desc.includes('Rozklus ' + wu + ' min') && fast.desc.includes('Výklus ' + cd + ' min'), 'the session text says the steps\' own warm-up and cool-down minutes (' + wu + ' / ' + cd + ')');
    // run every plan session as planned until a fast one with a pace target is today's (a missed day would soften it):
    // the sessions before the next such day are logged in one go, then the app restarts on that day
    let shown = null;
    for (let i = 0, day = '2026-12-02'; i < 8 && !shown && day; i++) {
      await t.dayTo(day, 'home');
      const step = await t.exec(`const d = T.derived(), F = VeyvoPlanner.SESSION_TYPES, today = '${day}';
        const paceOf = s => { let p = null; const visit = x => { if (!p && x.intensity === 'active' && x.target && x.target.type === 'pace') p = x.target; };
          s.workout.steps.forEach(x => x.kind === 'repeat' ? x.steps.forEach(visit) : visit(x)); return p ? [p.fastSecPerKm, p.slowSecPerKm] : null; };
        const days = [].concat(...d.plan.weeks.map(w => w.days)).filter(x => x.session && x.date >= today && !(x.runIds && x.runIds.length));
        const q = days.find(x => F[x.session.type].family === 'quality' && paceOf(x.session));
        if (!q) return { next: null };
        if (q.date === today) return { shown: { type: q.session.type, pace: paceOf(q.session) } };
        const st = JSON.parse(localStorage.getItem('veyvo-state'));
        for (const x of days.filter(x => x.date < q.date)) {
          const spec = F[x.session.type];
          st.runHistory.push({ id: 'ux-' + x.date, source: 'manual', date: x.date, type: spec.runType, distance: x.session.plannedKm, movingSeconds: Math.round(x.session.plannedMinutes * 60),
            effort: spec.rpe, note: '', planSessionId: x.session.id, completion: 'full', feel: 'asPlanned' });
        }
        localStorage.setItem('veyvo-state', JSON.stringify(st));
        return { next: q.date };`);
      shown = step.shown || null;
      day = step.next || null;
    }
    t.ok(shown, 'a fast session with a pace target comes up (' + JSON.stringify(shown) + ')');
    for (const lang of ['cs', 'en']) {
      if (!shown) break;
      await t.exec(`VeyvoUI.app.setLanguage('${lang}'); await T.go('home'); await T.sleep(200);`);
      const target = await t.js("T.text('[data-key=\"home-next-target\"]')");
      t.ok(target.includes(mm(shown.pace[0]) + '–' + mm(shown.pace[1])), `Home (${lang}) shows the ${shown.type} session's pace ${mm(shown.pace[0])}–${mm(shown.pace[1])} (${target})`);
      if (lang === 'en') t.equal(czechIn(target), null, 'English target line without Czech');
    }
    await t.exec("VeyvoUI.app.setLanguage('cs');");
  }
  await t.setSize(1480, 940);

  t.noErrors();
}, { timeout: 600000 });
