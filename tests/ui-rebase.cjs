// Electron UI test: 0.9.1 owner flow, a run logged after the plan was made lifts the coming weeks.
//   electron tests/ui-rebase.cjs           (npm run test:ui runs it with the repo's Electron)
// Covers: fresh onboarding (fitness, Tue/Thu/Sat) -> plan setup with 4 km a week -> a ~4 km plan;
// the run form (8 km in 35:00 at 145 bpm) -> the toast says the plan was lifted, the coming weeks start
// at the logged level and hold fast sessions and VO2max intervals; Undo keeps the run, puts the 4 km plan
// back and the no is respected; lifted again, then the run deleted: the plan goes back; no console errors.
'use strict';
const { run } = require('./ui-harness.cjs');

run('VEYVO UI: a logged run lifts a plan made from too few km', async t => {
  // ------------------------------------------------------------ 1. onboarding on a Sunday, as on the owner's phone: fitness, 3 days
  await t.dayTo('2026-11-29', 'home');
  await t.js("T.wait(() => document.querySelector('dialog[open] [data-key=\"onb-next\"]'), 3000, 'onboarding opens on first launch')");
  await t.exec(`
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-name"]'), 3000, 'goal step');
    T.input('dialog[open] [data-key="onb-name"]', 'Pepa');
    T.click('dialog[open] [data-key="onb-dist:fitness"]');
    await T.sleep(60);
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-days:3"]'), 3000, 'days step');
    for (const d of [0, 1, 2, 3, 4, 5, 6]) {
      const want = [1, 3, 5].includes(d);
      const b = T.need('dialog[open] [data-key="onb-days:' + d + '"]');
      if ((b.getAttribute('aria-pressed') === 'true') !== want) b.click();
    }
    T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => document.querySelector('dialog[open] [data-key="onb-opt-log"]'), 3000, 'start step');
    T.click('dialog[open] [data-key="onb-next"]');`);
  t.equal(await t.js("T.wait(() => T.state().profile.onboarded && T.state().profile.goalType, 3000, 'profile saved')"), 'fitness', 'onboarding saved a fitness goal');

  // ------------------------------------------------------------ 2. plan setup: a runner with 4 km a week
  await t.js("T.wait(() => document.querySelector('dialog[open] [data-key=\"ps-level:yes\"]'), 4000, 'plan setup opens after onboarding')");
  await t.exec(`
    T.click('dialog[open] [data-key="ps-level:yes"]');
    T.input('dialog[open] [data-key="ps-weekly"]', '4');
    T.click('dialog[open] [data-key="ps-hours:lt5"]');
    T.click('dialog[open] [data-key="ps-injury:no"]');
    await T.sleep(60);
    for (let i = 0; i < 8 && T.dialogs() > 0; i++) {
      if (T.$('dialog[open] [data-key="ps-race-none"]')) T.click('dialog[open] [data-key="ps-race-none"]');
      for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) b.click();
      const day = T.$('dialog[open] [data-key="ps-test-day:2026-12-01"]'); // Tuesday of plan week 1, as on the owner's phone
      if (day) day.click();
      await T.sleep(60);
      T.click('dialog[open] [data-key="ps-next"]');
      await T.sleep(250);
    }
    await T.wait(() => T.dialogs() === 0 && T.state().training.plan, 4000, 'plan created');`);
  const made = await t.exec(`const s = T.state(), d = T.derived();
    return { weekly: s.training.plan.inputs.weeklyKm, week1: d.plan.weeks[0].targetKm, id: s.training.plan.id, weeks: JSON.stringify(s.training.plan.weeks) };`);
  t.equal(made.weekly, 4, 'the plan is made from the declared 4 km a week');
  t.ok(made.week1 <= 6, 'its first week is small (' + made.week1 + ' km)');

  // ------------------------------------------------------------ 3. log 8 km in 35:00 at 145 bpm
  const logRun = async () => {
    await t.exec(`T.click('.sidebar [data-action="log-run"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="rd-distance"]'), 3000, 'run dialog');
      T.input('dialog[open] [data-key="rd-distance"]', '8');
      T.input('dialog[open] [data-key="rd-time"]', '35:00');
      T.input('dialog[open] [data-key="rd-hr-avg"]', '145');
      await T.sleep(60);
      T.click('dialog[open] [data-key="rd-save"]');
      await T.wait(() => T.state().runHistory.some(r => r.distance === 8), 3000, 'run saved');
      await T.wait(() => /navýšen/.test(T.toast()), 3000, 'lift toast');`);
  };
  await logRun();
  const lifted = await t.exec(`const s = T.state(), d = T.derived();
    const types = d.plan.weeks.slice(0, 9).map(w => (w.days || []).filter(x => x.session).map(x => x.session.type));
    const fast = { vo2: types.filter(ts => ts.includes('intervals')).length, quality: types.filter(ts => ts.some(x => VeyvoPlanner.SESSION_TYPES[x].family === 'quality')).length };
    return { toast: T.toast(), weekly: s.training.plan.inputs.weeklyKm, week1: d.plan.weeks[0].targetKm, week3: d.plan.weeks[2].targetKm,
      id: s.training.plan.id, check: d.planCheck && d.planCheck.violations, fast };`);
  t.match(lifted.toast, /Plán podle tvých běhů navýšen: počítá teď zhruba s \d+ km týdně/, 'the toast says the plan was lifted (' + lifted.toast + ')');
  t.match(lifted.toast, /Vrátit/, 'with Undo');
  t.ok(lifted.weekly >= 15, 'the plan now starts from the run (' + lifted.weekly + ' km a week)');
  t.ok(lifted.week1 >= 10 && lifted.week3 >= 14, 'week 1 ' + lifted.week1 + ' km, week 3 ' + lifted.week3 + ' km');
  t.equal(lifted.id, made.id, 'the same plan, not a new one');
  t.equal(lifted.check, [], 'the planner guard finds no rule violation');
  t.ok(lifted.fast.quality >= 6 && lifted.fast.vo2 >= 2, 'the first 9 weeks: ' + lifted.fast.quality + ' with a fast session, ' + lifted.fast.vo2 + ' with VO2max intervals');
  await t.js('T.closeDialogs()');
  // the 8 km run counted as the talk test: the old test day is an ordinary session now, without the test text
  await t.js("T.go('plan')");
  const next = await t.exec(`return { test: T.derived().plan.test.state, slot: T.state().training.plan.test.sessionId, id: T.derived().plan.next && T.derived().plan.next.id, text: T.text('.plan-next') };`);
  t.equal(next.test, 'done', 'the run counted as the talk test');
  t.equal(next.id, next.slot, 'the next session sits on the old test day (' + next.slot + ')');
  t.ok(!/naplno|tak, aby šlo mluvit/.test(next.text), 'its card shows no test instructions (' + next.text.slice(0, 80) + ')');

  // ------------------------------------------------------------ 4. Undo: the run stays, the plan goes back, and stays back
  const undo = await t.exec(`await T.toastAction(); await T.wait(() => T.state().training.plan.inputs.weeklyKm === 4, 3000, 'lift undone');
    const s = T.state();
    return { runs: s.runHistory.length, weeks: JSON.stringify(s.training.plan.weeks), rb: !!s.training.plan.rebasedFrom,
      dismissed: (s.training.dismissed || []).map(x => x.key) };`);
  t.equal([undo.runs, undo.weeks === made.weeks, undo.rb], [1, true, false], 'Undo keeps the run and puts the 4 km plan back');
  t.equal(undo.dismissed, ['rebase:' + made.id], 'and remembers the no');
  await t.exec(`await VeyvoUI.app.update(s => { s.runHistory = s.runHistory.map(r => Object.assign({}, r, { note: 'pohoda' })); }, { reason: 'run-edit' }); await T.sleep(100);`);
  t.equal(await t.js('T.state().training.plan.inputs.weeklyKm'), 4, 'editing the run does not lift the plan again after the no');

  // ------------------------------------------------------------ 5. lifted again, then the run deleted: back with a toast
  await t.exec(`await VeyvoUI.app.update(s => { s.training = Object.assign({}, s.training, { dismissed: [] }); }, { reason: 'run-edit' });
    await T.wait(() => /navýšen/.test(T.toast()), 3000, 'lift toast again');`);
  t.ok(await t.js('T.state().training.plan.inputs.weeklyKm') >= 15, 'without the no the same run lifts the plan again');
  // deleted in the run dialog: one toast says both, and its Undo brings back the run and the lifted plan (0.9.2)
  const lifted2 = await t.js('JSON.stringify(T.state().training.plan.weeks)');
  const id = await t.js('T.state().runHistory[0].id');
  await t.exec(`T.go('progress'); await T.wait(() => document.querySelector('[data-key="prog-run-${id}"]'), 3000, 'run in the log');
    T.click('[data-key="prog-run-${id}"]'); await T.wait(() => document.querySelector('dialog[open] [data-key="rd-delete"]'), 3000, 'detail');
    T.click('dialog[open] [data-key="rd-delete"]'); await T.wait(() => !T.state().runHistory.length && T.dialogs() === 0, 3000, 'deleted');
    await T.wait(() => /zpět/.test(T.toast()), 3000, 'revert in the delete toast');`);
  const back = await t.exec(`const s = T.state(); return { toast: T.toast(), weekly: s.training.plan.inputs.weeklyKm, weeks: JSON.stringify(s.training.plan.weeks) };`);
  t.match(back.toast, /smazán.*plán je zpět zhruba na 4 km týdně.*Vrátit/, 'the delete toast says the plan went back too (' + back.toast + ')');
  t.equal([back.weekly, back.weeks === made.weeks], [4, true], 'the deleted run takes the lift with it');
  await t.exec(`await T.toastAction(); await T.wait(() => T.state().runHistory.length === 1, 3000, 'run back');`);
  const restored = await t.exec(`const s = T.state(); return { weekly: s.training.plan.inputs.weeklyKm, weeks: JSON.stringify(s.training.plan.weeks), rb: !!s.training.plan.rebasedFrom };`);
  t.equal([restored.weekly >= 15, restored.weeks === lifted2, restored.rb], [true, true, true], 'one Undo brings back the run and the lifted plan');

  // ------------------------------------------------------------ 6. Strava brings the twin of the typed run: the plan stays
  t.ipc.set('strava-sync', () => [{ id: '8801', name: 'Ranní běh', sportType: 'Run', startDate: '2026-11-29T07:00:00Z', startDateLocal: '2026-11-29T08:00:00Z', distanceKm: 8.03, movingTime: 2120, elapsedTime: 2200, averageHeartrate: 146, totalElevationGain: 20 }]);
  const synced = await t.exec(`await VeyvoUI.app.strava.sync({ manual: true }); await T.sleep(150);
    const s = T.state(); return { ids: s.runHistory.map(r => r.id), from: s.training.plan.rebasedFrom.runs.map(x => x.id), weeks: JSON.stringify(s.training.plan.weeks), toast: T.toast() };`);
  t.equal(synced.ids.length, 1, 'the twin merged into the typed run');
  t.equal(synced.from, synced.ids, 'the lift follows the merged run (' + synced.ids + ')');
  t.equal(synced.weeks === lifted2, true, 'the plan did not change');
  t.ok(!/plán/i.test(synced.toast), 'no plan toast after the sync (' + synced.toast + ')');

  t.noErrors();
}, { timeout: 120000 });
