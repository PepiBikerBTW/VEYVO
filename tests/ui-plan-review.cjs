// Electron UI test: the 0.6 plan review scenarios (tests/ui-plan.cjs is the happy path; two suites, so a slow
// CI machine finishes each of them).
//   electron tests/ui-plan-review.cjs     (npm run test:ui runs it with the repo's Electron)
//   <linux electron> --ozone-platform=headless --no-sandbox tests/ui-plan-review.cjs
// Covers: a beginner (cs + en), a race too soon / too far (no dead end), Kondice past week 12, a health "yes"
// after the plan was made, an early and unlinked test, the move dialog, a re-test proposal, a goal change, race
// day, a finished plan, "Smazat všechna data", declared values that are too old, a run logged twice, the plan states of the second review
// (stop, doctor, illness, "Byl to ten test?", after a race, a full week, a session run on another day) and the first
// test after a break or with a fever, all from the real engine; no console errors.
'use strict';
const { run } = require('./ui-harness.cjs');

const CZECH = /[ěščřžůťďňĚŠČŘŽŮŤĎŇáíéýúÁÍÉÝÚ]|(?:\b(?:běh|týden|dnes|zítra|neděle|úterý|cíl|plán|tempo na)\b)/i;
const USER_TEXT = ['Pepa', 'Jana', 'Čeština'];
const strip = text => USER_TEXT.reduce((s, u) => s.split(u).join(''), text);

run('VEYVO UI: plan review scenarios (beginner, refusals, health, test, moves, race day, finished plan)', async t => {
  async function dayTo(today, hash) {
    await t.dayTo(today, hash || 'plan');
    t.equal(await t.js('VeyvoUI.app.today()'), today, 'the app runs on ' + today);
  }
  const czechIn = text => { const s = strip(text); const hit = s.match(CZECH); return hit ? s.slice(Math.max(0, hit.index - 40), hit.index + 40).replace(/\s+/g, ' ') : null; };

  // ------------------------------------------------------------ helpers of the review scenarios
  const bareState = extra => t.exec(`const s = VeyvoStore.DEFAULT_STATE(); Object.assign(s.profile, { name: 'Jana', onboarded: true, targetSeconds: null, days: [1, 3, 6] }, ${JSON.stringify(extra || {})}); s.ui.lastSeenVersion = null; return JSON.stringify(s);`);
  /** Goes through plan setup; answers: { level: 'yes'|'no', km, longest, yes: 'chestPain' | null }. Stops on the summary. */
  const throughSetup = answers => t.exec(`
    const a = ${JSON.stringify(answers)};
    for (let i = 0; i < 10; i++) {
      const d = T.need('dialog[open]');
      if (T.$('.ps-step-summary', d)) return true;
      if (T.$('[data-key="ps-level:yes"]', d)) {
        T.click('[data-key="ps-level:' + a.level + '"]', d);
        T.input('dialog[open] [data-key="ps-weekly"]', String(a.km)); T.input('dialog[open] [data-key="ps-longest"]', String(a.longest));
        T.click('dialog[open] [data-key="ps-hours:lt5"]'); T.click('dialog[open] [data-key="ps-injury:no"]');
      }
      for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) T.need('[data-key="' + b.dataset.key + '"]').click();
      if (a.yes && T.$('dialog[open] [data-key="ps-scr:' + a.yes + ':yes"]')) T.click('dialog[open] [data-key="ps-scr:' + a.yes + ':yes"]');
      await T.sleep(60);
      T.click('dialog[open] [data-key="ps-next"]');
      await T.sleep(200);
    }
    return false;`);
  const finishSetup = () => t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.dialogs() === 0 && T.state().training.plan, 4000, 'plan created'); await T.sleep(200);`);
  const allTypes = () => t.exec(`const p = T.derived().plan; return (p.pre ? p.pre.days : []).concat(...p.weeks.map(w => w.days)).filter(x => x.session).map(x => x.session.type);`);

  // A fresh half-marathon plan waiting for its time trial on Sun 29. 11. (sections 13 and 14).
  await t.seed({ 'veyvo-state': await bareState({ goalDistanceKm: 21.1, goalType: 'race', raceDate: '2027-04-11', days: [1, 3, 5, 6] }) }, 'plan');
  await dayTo('2026-11-27');
  const stateA = await t.exec(`const r = VeyvoUI.app.plan.create({ intake: { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false },
    screening: [false, false, false, false, false, false, false], noRace: true, testDate: '2026-11-29' }); if (!r.ok) throw new Error(JSON.stringify(r.errors)); return JSON.stringify(T.state());`);

  // ------------------------------------------------------------ 10. a true beginner (cs + en)
  for (const lang of ['cs', 'en']) {
    const st = JSON.parse(await bareState({ goalDistanceKm: 5, goalType: 'race', raceDate: null }));
    st.language = lang;
    await t.seed({ 'veyvo-state': st }, 'home');
    await dayTo('2026-11-27', 'home');
    await t.exec("VeyvoUI.app.dialogs.open('planSetup', { reason: 'onboarding' }); await T.wait(() => T.$('dialog[open] [data-key=\"ps-level:no\"]'), 3000, 'plan setup');");
    t.ok(await t.exec(`T.click('dialog[open] [data-key="ps-level:no"]'); await T.sleep(60); T.input('dialog[open] [data-key="ps-weekly"]', '3'); T.input('dialog[open] [data-key="ps-longest"]', '2');
      T.click('dialog[open] [data-key="ps-hours:lt5"]'); T.click('dialog[open] [data-key="ps-injury:no"]'); await T.sleep(60); T.click('dialog[open] [data-key="ps-next"]');
      return T.wait(() => T.$$('dialog[open] .ps-screen-q').length === 7, 3000, 'health step');`), 'a beginner is asked the health questions too (' + lang + ')');
    t.match(await t.js('T.text(T.dialog())'), lang === 'cs' ? /není zdravotnický prostředek/ : /not a medical device/, 'with the medical-device notice (' + lang + ')');
    t.ok(await throughSetup({ level: 'no', km: 3, longest: 2 }), 'beginner setup reaches the summary (' + lang + ')');
    t.ok(!/naplno|all-out 5|5 km all/i.test((await t.js("T.text('dialog[open] .ps-sum-block')")).replace(/bez výkonu naplno/g, '')), 'no all-out session in the summary (' + lang + ')');
    if (lang === 'en') t.equal(czechIn(await t.js('T.dialog().innerText')), null, 'beginner summary in English without Czech');
    await finishSetup();
    const types = await allTypes();
    t.ok(types.includes('runWalk') && !types.some(x => ['timeTrial', 'tuneUp', 'intervals', 'tempo', 'hillSprints'].includes(x)), 'beginner plan: run-walk sessions, nothing hard (' + lang + ')');
    await t.js("T.go('plan')");
    const lib = await t.exec("return T.$$('.plan-tpl').map(x => x.dataset.tpl);");
    t.equal(lib, ['easy', 'long'], 'the library shows only easy sessions to a beginner (' + lang + ')');
    const planText = await t.js('T.pageText()');
    t.ok(!/3:5\d|4:00|20:00/.test(planText), 'no goal pace anywhere on the plan page (' + lang + ')');
    if (lang === 'en') t.equal(czechIn(planText), null, 'beginner plan page in English without Czech');
    await t.js("T.go('home')");
    const home = await t.exec("return { text: T.pageText(), cta: !!T.$('[data-key=\"home-goal-test\"]'), setup: !!T.$('[data-key=\"home-setup-cta\"]'), watch: !!T.$('[data-key=\"home-next-watch\"]') };");
    t.equal([home.cta, home.setup, home.watch], [false, false, true], 'Home shows the first session, not "log your first run" and no all-out test (' + lang + ')');
    t.ok(!/naplno|all-out/i.test(home.text), 'Home asks a beginner for nothing all-out (' + lang + ')');
    if (lang === 'en') t.equal(czechIn(home.text), null, 'beginner Home in English without Czech');
    // the talk test is logged a day early and unlinked: the plan goes on
    const testDay = await t.js("T.derived().plan.test.date");
    await dayTo(testDay, 'plan');
    await t.exec(`VeyvoUI.app.update(s => VeyvoStore.addRun(s, { date: VeyvoUI.app.today(), type: 'easy', distance: 2.6, movingSeconds: 1300, effort: 3, note: '' }, { today: VeyvoUI.app.today() }), {}); await T.sleep(100);`);
    t.equal(await t.js('[T.derived().plan.test.state, T.derived().plan.status]'), ['done', 'active'], 'an unlinked 20 min run counts as the talk test (' + lang + ')');
    t.ok(!/po prvním testu|after your first all-out|čeká na test|waiting for your test/.test(await t.js('T.pageText()')), 'and nothing waits for a test any more (M14, ' + lang + ')');
  }

  // ------------------------------------------------------------ 11. a race too soon or too far is no dead end
  await t.seed({}, 'home');
  await dayTo('2026-11-27', 'home');
  await t.exec(`await T.wait(() => T.$('dialog[open] [data-key="onb-acc-create"]'), 3000, 'onboarding'); T.click('dialog[open] [data-key="onb-next"]');
    await T.wait(() => T.$('dialog[open] [data-key="onb-race-date"]'), 3000, 'goal step');`);
  t.equal(await t.js("T.need('dialog[open] [data-key=\"onb-target\"]').value"), '', 'onboarding: no prefilled 20:00');
  await t.exec(`T.input('dialog[open] [data-key="onb-target"]', '24:00'); T.click('dialog[open] [data-key="onb-dist:10"]'); await T.sleep(60);`);
  t.equal(await t.js("T.need('dialog[open] [data-key=\"onb-target\"]').value"), '', 'a changed distance clears the target time');
  await t.exec(`T.input('dialog[open] [data-key="onb-target"]', '20:00'); T.click('dialog[open] [data-key="onb-next"]'); await T.sleep(80);`);
  t.match(await t.js('T.text(T.dialog())'), /rychlejší než světový rekord/, '10 km in 20:00 is refused with a clear message');
  for (const bad of ['2026-12-02', '2028-06-04']) {
    await t.exec(`T.input('dialog[open] [data-key="onb-target"]', ''); T.input('dialog[open] [data-key="onb-race-date"]', '${bad}'); T.click('dialog[open] [data-key="onb-next"]'); await T.sleep(80);`);
    t.match(await t.js('T.text(T.dialog())'), bad < '2027' ? /plán nevejde/ : /dál než 60 týdnů/, 'onboarding checks the race date ' + bad);
  }
  await t.exec(`T.input('dialog[open] [data-key="onb-race-date"]', ''); T.click('dialog[open] [data-key="onb-next"]'); await T.wait(() => T.$('dialog[open] [data-key^="onb-days:"]'), 3000, 'days'); await T.closeDialogs();`);
  for (const [raceDate, km] of [['2026-12-03', 10], ['2028-03-05', 10], ['2026-12-20', 42.195]]) {
    const st = JSON.parse(await bareState({ goalDistanceKm: km, goalType: 'race', raceDate }));
    await t.seed({ 'veyvo-state': st }, 'plan');
    await dayTo('2026-11-27', 'plan');
    await t.exec("VeyvoUI.app.dialogs.open('planSetup', { reason: 'onboarding' }); await T.wait(() => T.$('dialog[open] [data-key=\"ps-level:yes\"]'), 3000, 'plan setup');");
    t.ok(await throughSetup({ level: 'yes', km: 25, longest: 10 }), 'race ' + raceDate + ': setup reaches the summary');
    const fix = await t.exec(`return { disabled: T.need('dialog[open] [data-key="ps-next"]').disabled, keys: T.$$('dialog[open] [data-key^="ps-fix-"]').map(b => b.dataset.key), text: T.text('dialog[open] .ps-err') };`);
    t.ok(fix.disabled && fix.keys.includes('ps-fix-date') && fix.keys.includes('ps-fix-goal:fitness'), 'race ' + raceDate + ' (' + km + ' km): says why (' + fix.text.slice(0, 60) + ') and offers ' + fix.keys.join(', '));
    await t.exec(`T.click('dialog[open] [data-key="ps-fix-date"]'); await T.wait(() => T.$('dialog[open] [data-key="ps-race-date"]'), 3000, 'the goal step opens');
      T.input('dialog[open] [data-key="ps-race-date"]', '2027-06-06'); await T.sleep(60);`);
    t.ok(await throughSetup({ level: 'yes', km: 25, longest: 10 }), 'with another date the setup goes on');
    t.equal(await t.js("T.need('dialog[open] [data-key=\"ps-next\"]').disabled"), false, 'and the plan can be made');
    if (km === 42.195) {
      await finishSetup();
      t.equal(await t.js('[T.state().profile.raceDate, T.state().training.plan.goal.raceDate]'), ['2027-06-06', '2027-06-06'], 'the new date is saved with the plan');
    }
  }

  // ------------------------------------------------------------ 12. Kondice past its stored 12 weeks
  await t.seed({ 'veyvo-state': t.plans.fitnessGoal }, 'plan');
  await dayTo('2027-03-10');
  const kon = await t.exec("return { head: T.text('.plan-head'), board: T.text('.plan-week-tags') };");
  t.match(kon.head, /Kondice\s·\sblok\s4/, 'Kondice: the block goes on past the stored weeks');
  t.ok(!/blok\s4,\stýden/.test(kon.head), 'one week number in the header (the rolling chip), not a second one inside the block');
  t.match(kon.head, /Týden 15/, 'the header counts week 15');
  t.ok(!/z 1[26]/.test(kon.head), 'and shows no total for a rolling plan');
  t.match(kon.board, /Týden 15/, 'the week board agrees');

  // ------------------------------------------------------------ 13. a health "yes" after the plan was made
  await t.seed({ 'veyvo-state': stateA }, 'plan');
  await dayTo('2026-11-28');
  t.equal(await t.js('T.derived().plan.test.kind'), 'timeTrial', 'the plan waits for an all-out test');
  await t.exec(`VeyvoUI.app.dialogs.open('planSetup', { reason: 'screening' }); await T.wait(() => T.$('dialog[open] [data-key="ps-scr:chestPain:yes"]'), 3000, 'health questions');
    T.click('dialog[open] [data-key="ps-scr:chestPain:yes"]'); await T.sleep(60); T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.dialogs() === 0, 3000, 'saved'); await T.sleep(150);`);
  t.match(await t.js('T.toast()'), /bez|žádný výkon naplno/, 'the toast says the plan has no all-out efforts now');
  t.equal(await t.js('T.derived().plan.test.kind'), 'talkTest', 'the pending test becomes a talk test at once');
  t.ok(!(await allTypes()).some(x => ['timeTrial', 'tuneUp', 'hillSprints', 'intervals', 'reps', 'hills', 'fartlek', 'tempo', 'cruise'].includes(x)), 'no all-out or fast session is left anywhere in the plan');
  const afterYes = await t.exec("return { note: T.text('.ps-safety'), lib: T.$$('.plan-tpl').map(x => x.dataset.tpl), text: T.text('.plan-next') };");
  t.match(afterYes.note, /[Pp]oraď se s lékařem/, 'a persistent doctor note on the plan page');
  t.equal(afterYes.lib, ['easy', 'long'], 'no hard library session');
  t.ok(!/naplno/.test(afterYes.text.replace(/bez výkonu naplno/gi, '')), 'the card asks for nothing all-out');
  await t.js("T.go('home')");
  t.match(await t.js("T.text('.ps-safety')"), /[Pp]oraď se s lékařem/, 'and on Home');
  t.equal(await t.js("!!T.$('[data-key=\"home-goal-test\"]')"), false, 'Home offers no 5 km test');
  await t.reload();
  t.match(await t.js("T.text('.ps-safety')"), /[Pp]oraď se s lékařem/, 'the note survives a restart');
  // a new plan with the same answers keeps the note in the summary
  await t.exec("VeyvoUI.app.dialogs.open('planSetup', { reason: 'regenerate' }); await T.wait(() => T.$('dialog[open] [data-key=\"ps-next\"]'), 3000, 'plan setup');");
  t.ok(await throughSetup({ level: 'yes', km: 40, longest: 14, yes: 'heart' }), 'plan setup with a "yes" reaches the summary');
  const first13 = await t.exec("return { disabled: T.need('dialog[open] [data-key=\"ps-next\"]').disabled, keys: T.$$('dialog[open] [data-key^=\"ps-fix-\"]').map(b => b.dataset.key), text: T.text(T.dialog()) };");
  t.ok(first13.disabled && first13.keys.includes('ps-fix-doctor') && first13.keys.includes('ps-fix-goal:10k'), 'a serious "yes": no half-marathon plan, but a shorter goal or a doctor (' + first13.keys.join(', ') + ')');
  t.match(first13.text, /dokud ti lékař trénink nepovolí[\s\S]*není zdravotnický prostředek/, 'it says why, with the medical-device notice');
  await t.exec("T.click('dialog[open] [data-key=\"ps-fix-doctor\"]'); await T.wait(() => !T.need('dialog[open] [data-key=\"ps-next\"]').disabled, 3000, 'a doctor cleared the runner');");
  t.match(await t.js('T.text(T.dialog())'), /[Pp]oraď se s lékařem[\s\S]*není zdravotnický prostředek/, 'the summary has the doctor note and the medical-device notice');
  await finishSetup();
  t.equal(await t.js('T.state().training.safety.doctorConfirmedAt'), '2026-11-28', 'the confirmation is stored with the plan');
  t.ok(!(await allTypes()).some(x => ['timeTrial', 'tuneUp', 'hillSprints'].includes(x)), 'the new plan has no all-out session either');

  // ------------------------------------------------------------ 14. the test run a day early, not linked
  await t.seed({ 'veyvo-state': stateA }, 'plan');
  await dayTo('2026-11-28');
  await t.exec(`VeyvoUI.app.update(s => VeyvoStore.addRun(s, { date: '2026-11-28', type: 'test5k', distance: 5, movingSeconds: 1500, effort: 10, note: '', allOut: true }, { today: '2026-11-28' }), {}); await T.sleep(150);`);
  t.equal(await t.js('T.derived().plan.test.state'), 'needsConfirm', 'a test run a day early is recognised');
  t.match(await t.js("T.text('.plan-props')"), /Potvrdit tempa a spustit plán/, 'and its paces wait for the confirmation');
  t.match(await t.js("T.text('.plan-props')"), /Test 5 km za 25:00 \(28\. 11\.\)/, 'the proposal names the test');
  await t.exec(`T.click('[data-key^="plan-prop-accept:"]'); await T.wait(() => T.state().training.fitness.length === 1, 3000, 'accepted'); await T.sleep(100);`);
  const early = await t.exec("const f = T.state().training.fitness[0]; return { f: [f.fromMeters, f.weeklyKm > 0], st: T.derived().plan.status, pending: (T.derived().plan.test || {}).state };");
  t.equal([early.f, early.st, early.pending], [[5000, true], 'active', 'done'], 'the plan is active, asks for no second test, and the paces keep their basis (M12)');
  await dayTo('2026-11-29');
  t.ok(!/Kontrolní test 5 km/.test(await t.js("T.text('.plan-next')")), 'the next day no test is asked for');

  // ------------------------------------------------------------ 15. numbers, the move dialog
  await t.seed({ 'veyvo-state': t.plans.halfRunner }, 'plan');
  await dayTo('2026-12-01');
  const one = await t.exec(`const s = T.derived().plan.today; const card = T.text('.plan-next-stats');
    T.click('[data-key="plan-next-watch"]'); await T.wait(() => T.$('dialog[open] .ws-figs'), 3000, 'sheet');
    const want = VeyvoFormat.number(s.plannedKm, { minDecimals: 1, maxDecimals: 1 }).replace(/,0$/, '');
    await T.wait(() => T.text('dialog[open] .ws-figs').includes(want), 1500, 'the counted-up distance').catch(() => 0);
    const sheet = T.text('dialog[open] .ws-figs'); await T.closeDialogs();
    return { km: VeyvoFormat.number(s.plannedKm, { minDecimals: 1, maxDecimals: 1 }), min: String(Math.round(s.plannedMinutes)), card, sheet };`);
  t.ok(one.card.includes(one.km.replace(/,0$/, '')) && one.sheet.includes(one.km.replace(/,0$/, '')), 'the card and the watch sheet show the planner distance ' + one.km + ' km');
  t.ok(one.card.includes(one.min) || Number(one.min) >= 60, 'and its time ' + one.min + ' min');
  await t.exec(`T.click('[data-key="plan-week-day:2026-12-03"]'); await T.sleep(120);
    const item = T.$$('.plan-menu-item').filter(T.visible).find(b => /Přesunout/.test(b.textContent)); item.click();
    await T.wait(() => T.$('dialog[open] .plan-move-day'), 3000, 'move dialog');`);
  const move = await t.exec(`return { days: T.$$('dialog[open] .plan-move-day').map(b => [b.dataset.key.slice(10), b.getAttribute('aria-checked'), T.text('.plan-move-why', b)]), ok: T.$$('dialog[open] .dlg-foot .btn-primary')[0].disabled };`);
  const wed = move.days.find(x => x[0] === '2026-12-02');
  t.equal([wed[1], /méně než 48 hodin/.test(wed[2])], ['false', true], 'the day before (after the fartlek) says it would become an easy run and is not preselected');
  t.ok(move.days.filter(x => x[1] === 'true').every(x => !x[2]), 'only a day without objections can be preselected');
  await t.exec(`T.click('dialog[open] [data-key="plan-move:2026-12-02"]'); T.$$('dialog[open] .dlg-foot .btn-primary')[0].click(); await T.wait(() => T.dialogs() === 0, 3000, 'moved'); await T.sleep(350);`);
  t.match(await t.js('T.toast()'), /místo tréninku[\s\S]*lehký běh/, 'the toast says what really happened');
  await t.exec('await T.toastAction(); await T.sleep(150);');

  // ------------------------------------------------------------ 16. a re-test proposal, accepted without a loop
  const back = JSON.parse(JSON.stringify(t.plans.halfRunner));
  const easyOn = (date, km) => ({ id: 'm-x-' + date, source: 'manual', date, startTime: null, type: 'easy', distance: km, movingSeconds: Math.round(km * 380), effort: 3, note: '' });
  ['2026-12-03', '2026-12-05', '2026-12-08', '2026-12-10', '2026-12-12', '2026-12-13', '2026-12-15', '2026-12-17', '2026-12-19', '2026-12-20'].forEach(d => back.runHistory.push(easyOn(d, 10)));
  ['2027-01-12', '2027-01-14', '2027-01-16', '2027-01-17', '2027-01-19', '2027-01-21', '2027-01-23', '2027-01-24', '2027-01-26', '2027-01-28', '2027-01-30', '2027-01-31'].forEach(d => back.runHistory.push(easyOn(d, 8)));
  await t.seed({ 'veyvo-state': back }, 'plan');
  let retest = null;
  for (const day of ['2027-01-26', '2027-01-29', '2027-02-01']) {
    const cut = JSON.parse(JSON.stringify(back));
    cut.runHistory = cut.runHistory.filter(r => r.date < day);
    await t.seed({ 'veyvo-state': cut }, 'plan');
    await dayTo(day);
    retest = await t.js("(T.derived().proposals.find(p => p.kind === 'retest') || {}).key || null");
    if (retest) break;
  }
  t.ok(/^retest:/.test(retest), 'after a 23-day break the plan proposes a re-test (' + retest + ')');
  const before16 = await t.exec(`return { id: T.state().training.plan.id, card: T.text('.plan-props'), days: T.$$('.plan-prop-days [role="radio"]').map(b => b.dataset.key), hist: T.state().training.history.length };`);
  t.match(before16.card, /Návrh úpravy plánu/, 'the card is called a plan change, not "new paces"');
  t.ok(before16.days.length > 0, 'it offers days for the test');
  await t.exec(`T.click('[data-key="plan-prop-accept:${retest}"]'); await T.wait(() => (T.state().training.plan.test || {}).purpose === 'retest', 3000, 'scheduled'); await T.sleep(150);`);
  const after16 = await t.exec(`return { dialogs: T.dialogs(), id: T.state().training.plan.id, hist: T.state().training.history.length, left: T.derived().proposals.filter(p => p.kind === 'retest').length, toast: T.toast(), test: T.derived().plan.test.state };`);
  t.equal([after16.dialogs, after16.id, after16.hist, after16.left, after16.test], [0, before16.id, 0, 0, 'pending'], 'accepting schedules the test in the same plan: no wizard, no new plan, no loop');
  t.match(after16.toast, /Test je v plánu/, 'the toast says when');
  await t.exec('await T.toastAction(); await T.sleep(150);');
  t.equal(await t.js("[(T.state().training.plan.test || {}).purpose || null, T.derived().proposals.filter(p => p.kind === 'retest').length]"), [null, 1], 'Undo takes it back');
  await t.exec(`T.click('[data-key="plan-prop-decline:${retest}"]'); await T.sleep(150);`);
  t.match(await t.js('T.toast()'), /Plán zůstává beze změny/, 'declining a plan change does not talk about paces');
  t.equal(await t.js("T.derived().proposals.filter(p => p.kind === 'retest').length"), 0, 'and it does not come back');

  // ------------------------------------------------------------ 17. the goal changes mid-plan
  const changed = JSON.parse(JSON.stringify(t.plans.halfRunner));
  Object.assign(changed.profile, { goalDistanceKm: 10, targetSeconds: 2940, raceDate: null });
  await t.seed({ 'veyvo-state': changed }, 'plan');
  await dayTo('2026-12-01');
  const mix = await t.js("T.text('.plan-head')");
  t.match(mix, /1:5\d:\d\d|2:0\d:\d\d/, 'the prediction stays the half marathon of the plan');
  t.ok(!/52:5|49:00/.test(mix), 'nothing of the 10 km goal is mixed in');
  t.match(mix, /tlačítkem „Nový plán“/, 'the note names the button');

  // ------------------------------------------------------------ 18. race day and after it
  await t.seed({ 'veyvo-state': t.plans.halfRunner }, 'plan');
  await dayTo('2027-04-11');
  const race = await t.js("T.text('.plan-next')");
  t.match(race, /Doporučený čas[\s\S]*Tempo/, 'race day: time and pace on the card');
  t.match(race, /Prvních 5 km/, 'with the race strategy');
  t.ok(!/mg|Podle pocitu/.test(race), 'no caffeine dose and no "by feel" target');
  await t.exec(`T.click('[data-key="plan-ready-in-readiness:2"]'); await T.wait(() => (T.state().recoveryLogs.find(l => l.date === '2027-04-11') || {}).readiness === 2, 4000, 'saved'); await T.sleep(200);`);
  const tired = await t.exec(`return { text: T.text('.plan-next'), buttons: T.$$('[data-key^="plan-ready-in-choice:"]').length, menu: T.$$('[data-date="2027-04-11"] .plan-menu-item').map(b => T.text(b)) };`);
  t.equal([tired.buttons, tired.menu], [0, ['Do hodinek']], 'a tired race day offers no shorten or move, and neither does the day menu');
  t.match(tired.text, /Závod je dnes: neměníme ho/, 'but says to start carefully');
  await dayTo('2027-04-12');
  const over = await t.exec(`return { head: T.text('.plan-head'), finish: T.text('.plan-finish'), props: !!T.$('.plan-props') };`);
  t.match(over.head, /závod je za tebou/, 'the day after: the header says the race is over');
  t.ok(!/závod tento týden|Pokud splníš plán|Dnes/.test(over.head), 'without a forecast');
  t.match(over.finish, /Jak dopadl závod\?/, 'and the plan asks for the result');
  t.equal(over.props, false, 'no proposals after the race');
  await t.js("T.go('home')");
  t.match(await t.js("T.text('.home-prop')"), /Jak dopadl závod\?/, 'Home asks too');
  t.equal(await t.js("T.derived().nextSession.date === (T.derived().plan.next || {}).date"), true, 'Home and the plan board agree on the next session');
  await t.exec(`T.click('[data-key="home-finish-log"]'); await T.wait(() => T.$('dialog[open] [data-key="rd-time"]'), 3000, 'run dialog');`);
  const pre = await t.exec("return [(T.$('dialog[open] [data-key^=\"rd-type:\"][aria-checked=\"true\"]') || { dataset: {} }).dataset.value, T.need('dialog[open] [data-key=\"rd-distance\"]').value, T.$('dialog[open] [data-key=\"rd-date\"]').value];");
  t.equal(pre, ['race', '21,1', '2027-04-11'], 'the race result is prefilled');
  await t.exec(`T.input('dialog[open] [data-key="rd-time"]', '2:05:00'); const e = T.$('dialog[open] [data-key="rd-effort:10"]'); if (e) e.click(); const a = T.$('dialog[open] [data-key="rd-allout:yes"]'); if (a) a.click(); await T.sleep(60);
    T.click('dialog[open] [data-key="rd-save"]'); await T.wait(() => T.derived().plan.finish.result, 3000, 'result'); await T.closeDialogs(); await T.go('plan');`);
  t.match(await t.js("T.text('.plan-finish')"), /Závod 21,1\s*km za 2:05:00/, 'the result is shown');
  await t.js("T.go('home')");
  t.ok(!/Jak dopadl závod/.test(await t.js('T.pageText()')), 'and nobody asks again');
  await dayTo('2027-06-15');
  t.ok(!/vynecháno|závod tento týden|Pokud splníš plán/.test(await t.js("T.text('.plan-head') + T.text('.plan-finish')")), 'two months later the finished plan still looks finished');

  // ------------------------------------------------------------ 19. "Smazat všechna data" leaves no raw copies
  await t.seed({ 'veyvo-state': t.plans.halfRunner, 'veyvo-state-backup-v2': '{"schemaVersion":2}', 'veyvo-state-corrupt-2026': 'x' }, 'home');
  await dayTo('2026-12-01', 'home');
  await t.exec(`VeyvoUI.app.dialogs.open('settings', { section: 'data' }); await T.wait(() => T.$('dialog[open] [data-key="set-wipe-start"]'), 3000, 'danger zone');
    T.click('dialog[open] [data-key="set-wipe-start"]'); await T.wait(() => T.$('dialog[open] [data-key="set-wipe-input"]'), 3000);
    T.input('dialog[open] [data-key="set-wipe-input"]', VeyvoUI.settings.confirmWord('cs')); T.click('dialog[open] [data-key="set-wipe-go"]');
    await T.wait(() => T.state().runHistory.length === 0, 4000, 'wiped'); await T.sleep(100);`);
  t.equal(await t.js("Object.keys(localStorage).filter(k => /^veyvo-state-/.test(k))"), [], 'copies of older data are gone (they can hold health answers)');
  await t.exec('await T.toastAction(); await T.wait(() => T.state().runHistory.length > 0, 4000, "undo"); await T.sleep(100);');
  t.equal(await t.js("Object.keys(localStorage).filter(k => /^veyvo-state-/.test(k)).sort()"), ['veyvo-state-backup-v2', 'veyvo-state-corrupt-2026'], 'Undo brings them back');
  await t.js('T.closeDialogs()');

  // ------------------------------------------------------------ 20. declared values over 30 days old are asked again
  const old = JSON.parse(await bareState({ goalDistanceKm: 10, goalType: 'race', raceDate: '2027-03-07' }));
  old.training.intake = { level: 'runner', weeklyKm: 45, longestKm: 18, weeklyHours: 'lt5', injury: false, at: '2026-09-21' };
  await t.seed({ 'veyvo-state': old }, 'plan');
  await dayTo('2026-10-28');
  await t.exec(`VeyvoUI.app.dialogs.open('planSetup', { reason: 'onboarding' }); await T.wait(() => T.$('dialog[open] [data-key="ps-longest"]'), 3000, 'running step');`);
  const asked = await t.exec("return { weekly: T.$('dialog[open] [data-key=\"ps-weekly\"]').value, longest: T.$('dialog[open] [data-key=\"ps-longest\"]').value, text: T.text('dialog[open] .ps-step') };");
  t.equal([asked.weekly, asked.longest], ['', ''], 'a 37 days old weekly km and longest run are not prefilled');
  t.match(asked.text, /Naposledy zadáno 18\s*km \(21\. 9\. 2026\)/, 'the old value and its date are shown');
  await t.js('T.closeDialogs()');

  // ------------------------------------------------------------ 21. the same run logged twice
  const twice = JSON.parse(await bareState({ goalDistanceKm: 10, goalType: 'race', raceDate: null }));
  const run21 = (id, km, startTime) => ({ id, source: 'strava', stravaActivityId: id.slice(7), date: '2026-11-25', startTime, type: 'run', name: 'Běh', distance: km, movingSeconds: 3600, effort: null, note: '', averageHeartrate: null, elevationGain: null });
  twice.runHistory = [run21('strava-1', 10, '17:00'), run21('strava-2', 10.1, '17:02')];
  await t.seed({ 'veyvo-state': twice }, 'progress');
  await dayTo('2026-11-27', 'progress');
  t.equal(await t.js('[T.derived().totals.distanceKm, T.derived().runsDesc.length]'), [10.1, 2], 'the volume counts the run once, the log keeps both records');
  t.match(await t.js('T.pageText()'), /dvojí záznam, nepočítá se/, 'the log marks the record that does not count');
  await t.exec(`VeyvoUI.app.dialogs.open('run', { mode: 'edit', runId: 'strava-1' }); await T.wait(() => T.$('dialog[open] [data-key="rd-dup-count"]'), 3000, 'the double record note');
    T.click('dialog[open] [data-key="rd-dup-count"]'); await T.wait(() => T.derived().runs.length === 2, 3000, 'both count');`);
  t.equal(await t.js('T.derived().totals.distanceKm'), 20.1, '"Je to jiný běh" counts both');
  await t.exec("await T.toastAction(); await T.wait(() => T.derived().runs.length === 1, 3000, 'undo'); await T.closeDialogs();");
  t.ok(true, 'and Undo takes it back');

  // ------------------------------------------------------------ 22. states of the plan, all from the real engine (cs + en, phone)
  await t.setSize(412, 915);
  /** stateA (a fresh plan waiting for its test on Sun 29. 11.) on `day` after the page code `change` (s = the state). */
  const scenario = async (day, change, lang) => {
    await t.seed({ 'veyvo-state': stateA }, 'plan');
    await dayTo(day);
    await t.exec(`VeyvoUI.app.setLanguage('${lang}');
      const add = (date, type, km, sec, x) => { const r = VeyvoStore.addRun(s, Object.assign({ date, type, distance: km, movingSeconds: sec }, x), { today: date, id: 'm-' + date + '-' + km }); if (!r.ok) throw new Error(JSON.stringify(r.errors)); s = r.state; };
      let s = JSON.parse(JSON.stringify(T.state()));
      ${change}
      VeyvoUI.app.update(() => s, {}); await T.go('plan'); await T.sleep(150);`);
  };
  const onPlan = sel => t.js("T.text('[data-page=\"plan\"] " + sel + "')");
  const cell = date => t.js(`T.text('[data-page="plan"] .plan-day[data-date="${date}"]')`);
  const sideways = () => t.js("document.documentElement.scrollWidth > innerWidth || T.need('#main').scrollWidth > T.need('#main').clientWidth + 1");
  const PAIN = "for (let i = 1; i <= 13; i += 2) add(VeyvoRuns.addDays('2026-11-30', i), 'easy', 6, 2400, { pain: { area: 'calf', level: 6 } });";
  for (const lang of ['cs', 'en']) {
    const re = (cs, en) => (lang === 'cs' ? cs : en);
    const noCzech = async (text, label) => { if (lang === 'en') t.equal(czechIn(text), null, label + ' in English without Czech'); };
    // a pain that does not go away
    await scenario('2026-12-14', PAIN, lang);
    t.equal(await t.js('[T.derived().plan.health.state, T.derived().plan.next, T.derived().nextSession, T.derived().predictionHidden]'), ['stop', null, null, true], 'persistent pain: stop, no session, no prediction (' + lang + ')');
    const stop = await onPlan('.ps-health');
    t.match(stop, re(/zajdi k lékaři nebo fyzioterapeutovi/i, /see a doctor or a physiotherapist/i), 'see a professional (' + lang + ')');
    await noCzech(stop + await onPlan('.plan-next'), 'the stop state');
    t.match(await onPlan('.plan-next'), re(/Teď bez běhu/, /No running now/), 'the card offers nothing (' + lang + ')');
    t.match(await cell('2026-12-15'), re(/Dokud bolest trvá/, /While the pain lasts/), 'the week says why a day is empty (painStop, ' + lang + ')');
    t.equal(await t.js("T.need('[data-slot=\"next-badge\"]').hidden"), true, 'and the navigation names no next run (' + lang + ')');
    t.equal(await sideways(), false, 'no sideways scroll (' + lang + ')');
    await t.js("T.go('home')");
    t.equal(await t.js("[!!T.$('[data-page=\"home\"] .ps-health'), !!T.$('[data-key=\"home-next-watch\"]')]"), [true, false], 'Home shows the note and no session (' + lang + ')');
    await t.exec("T.click('[data-page=\"home\"] [data-key=\"health-pain-clear\"]'); await T.wait(() => T.$('dialog.dlg-confirm[open]'), 3000, 'asks first');");
    t.match(await t.js("T.text('dialog.dlg-confirm[open]')"), re(/Bolest odezněla/, /The pain is gone/), 'asks before it is stored (' + lang + ')');
    await t.exec("T.click('dialog.dlg-confirm[open] .btn-primary'); await T.wait(() => T.state().training.safety.painClearedAt === '2026-12-14', 3000, 'stored');");
    t.equal(await t.js('[T.derived().plan.health.state, (T.derived().nextSession || {}).date > "2026-12-13"]'), ['painReturn', true], 'afterwards short easy runs come back (' + lang + ')');
    await t.exec("await T.toastAction(); await T.wait(() => T.derived().plan.health.state === 'stop', 3000, 'undo');");
    t.ok(true, 'Undo takes the confirmation back (' + lang + ')');

    // a serious "yes"
    await scenario('2026-11-28', "s = VeyvoStore.recordScreening(s, { answers: [true, false, false, false, false, false, false] }, { today: '2026-11-28' }).state;", lang);
    t.equal(await t.js('T.derived().plan.health.state'), 'doctor', 'a serious "yes" (' + lang + ')');
    await noCzech(await onPlan('.ps-health'), 'the doctor state');
    await t.exec("T.click('[data-page=\"plan\"] [data-key=\"health-doctor-clear\"]'); await T.wait(() => T.$('dialog.dlg-confirm[open]'), 3000, 'asks first'); T.click('dialog.dlg-confirm[open] .btn-primary'); await T.wait(() => T.state().training.safety.doctorConfirmedAt === '2026-11-28', 3000, 'stored');");
    t.equal(await t.js('[T.derived().plan.health, T.derived().plan.meta.intensity, T.derived().plan.test.kind, T.derived().predictionHidden]'), [null, 'moderate', 'talkTest', true], 'a doctor approved running: moderate, still nothing all-out and no prediction (' + lang + ')');
    t.match(await onPlan('.ps-safety'), re(/[Pp]oraď se s lékařem/, /[Tt]alk to a doctor/), 'the note about all-out efforts stays (' + lang + ')');
    await dayTo('2027-04-11');
    t.equal(await t.js("(x => [x.type, x.race.targetSeconds, x.race.targetPace])(T.derived().plan.today)"), ['race', null, null], 'race day after a "yes": no target time or pace from the engine (' + lang + ')');

    // illness
    await scenario('2026-12-01', "s = VeyvoStore.upsertRecovery(s, { date: '2026-12-01', ill: true }, { today: '2026-12-01' }).state;", lang);
    t.equal(await t.js('[T.derived().plan.health.state, T.derived().plan.today]'), ['ill', null], 'an ill day is rest (' + lang + ')');
    t.match(await cell('2026-12-01'), re(/Nemoc potřebuje klid/, /Illness needs rest/), 'the week says why (illRest, ' + lang + ')');
    t.ok(await t.js("!!T.$('[data-page=\"plan\"] [data-key=\"plan-ready-in-ill:no\"]')"), '"I am well" is one tap away (' + lang + ')');

    // "Byl to ten test?"
    const TEST = "add('2026-11-29', 'run', 10.3, 3600);";
    await scenario('2026-11-30', TEST, lang);
    t.equal(await t.js('[T.derived().plan.test.state, T.derived().plan.test.confirm]'), ['needsConfirm', 'run'], 'an unlinked run on the test day asks (' + lang + ')');
    t.match(await onPlan('.ps-testrun'), re(/Byl to ten test\?/, /Was it the test\?/), '"Byl to ten test?" (' + lang + ')');
    await noCzech(await onPlan('.ps-testrun') + await onPlan('.plan-next'), 'the question');
    t.equal(await sideways(), false, 'no sideways scroll with the question (' + lang + ')');
    await t.exec("T.click('[data-page=\"plan\"] [data-key=\"testrun-yes\"]'); await T.wait(() => T.$('dialog[open] [data-key=\"testrun-time\"]'), 3000, 'the 5 km time'); T.input('dialog[open] [data-key=\"testrun-time\"]', '25:00'); T.click('dialog[open] [data-key=\"testrun-save\"]'); await T.wait(() => T.dialogs() === 0 && T.derived().plan.test.confirm === 'result', 3000, 'the test is logged');");
    t.equal(await t.js("[Math.round(T.state().runHistory.reduce((a, r) => a + r.distance, 0) * 10) / 10, T.derived().proposals.map(p => p.kind)]"), [10.3, ['initial']], 'the 5 km test and the rest keep 10,3 km, and the paces wait for the confirmation (' + lang + ')');
    await t.exec("await T.toastAction(); await T.wait(() => T.derived().plan.test.confirm === 'run', 3000, 'one undo'); T.click('[data-page=\"plan\"] [data-key=\"testrun-no\"]'); await T.wait(() => T.derived().plan.test.state === 'pending', 3000, 'no');");
    t.ok(await t.js("T.derived().plan.test.date >= '2026-12-13'"), '"Ne": the test moves at least 14 days on (' + lang + ')');
    await scenario('2026-11-30', "add('2026-11-29', 'test5k', 5, 1500, { planSessionId: 'plan-2026-11-29', completion: 'stopped' });", lang);
    t.equal(await t.js('T.derived().plan.test.state'), 'attempted', 'a stopped test (' + lang + ')');
    t.match(await onPlan('.ps-attempted'), re(/nejdřív za 14 dní/, /14 days at the earliest/), 'says when a new one comes (' + lang + ')');

    // "Proběhl test?": the test day passed without a run of a runner whose runs are imported
    await scenario('2026-11-30', "s = VeyvoStore.importStravaRuns(s, [{ id: 'strava-77', stravaActivityId: '77', source: 'strava', date: '2026-11-24', startTime: '07:10', type: 'run', distance: 8, movingSeconds: 2900, name: 'Run', effort: null, note: '' }]).state;", lang);
    t.equal(await t.js('[T.derived().plan.test.state, T.derived().plan.test.confirm, T.derived().plan.test.missed]'), ['needsConfirm', 'missed', '2026-11-29'], 'a test day without a run asks first (' + lang + ')');
    t.match(await onPlan('.ps-testmissed'), re(/Proběhl test\?/, /Did the test happen\?/), '"Proběhl test?" (' + lang + ')');
    await noCzech(await onPlan('.ps-testmissed') + await onPlan('.plan-next'), 'the missed test');
    t.equal(await sideways(), false, 'no sideways scroll with the missed test (' + lang + ')');
    await t.exec("T.click('[data-page=\"plan\"] [data-key=\"testmissed-no\"]'); await T.wait(() => T.derived().plan.test.state === 'pending', 3000, 'no test');");
    t.ok(await t.js("T.derived().plan.test.date > '2026-11-30'"), 'it moves after the answer (' + lang + ')');

    // a severe pain: three days off
    await scenario('2026-12-02', "add('2026-12-01', 'easy', 5, 1900, { pain: { area: 'knee', level: 8 } });", lang);
    t.equal(await t.js('[T.derived().plan.health.state, T.derived().plan.health.code, T.derived().plan.today, (T.derived().nextSession || {}).date > "2026-12-04"]'), ['pain', 'painSevere', null, true], 'three days off after a severe pain (' + lang + ')');
    t.match(await onPlan('.ps-health'), re(/tři dny bez běhu/, /three days without running/), 'says it (' + lang + ')');
    await noCzech(await onPlan('.ps-health') + await onPlan('.plan-next'), 'the severe pain');

    // after a race, a full week, a session run on another day
    await scenario('2026-11-30', "add('2026-11-28', 'race', 21.1, 6300, { effort: 10, allOut: true });", lang);
    const after = await onPlan('.ps-afterrace');
    t.match(after, re(/Zotavení po závodě.*8\. 12\..*12\. 12\./, /Recovery after the race.*8 Dec.*12 Dec/), 'after a race: until when (' + lang + ')');
    await noCzech(after, 'the race note');
    t.equal(await t.js("T.derived().plan.weeks[0].days.filter(x => x.session && x.session.date < '2026-12-08').some(x => x.session.key)"), false, 'no hard session in those days (' + lang + ')');
    await scenario('2026-12-04', "['2026-11-30', '2026-12-01', '2026-12-02'].forEach(d => add(d, 'easy', 20, 8000, { effort: 4 }));", lang);
    const full = await t.js("T.derived().plan.weeks[0].days.filter(x => x.note && x.note.code === 'weekDone').map(x => x.date)");
    t.ok(full.length > 0, 'a week run far over its target is done (' + full.join(', ') + ', ' + lang + ')');
    t.match(await cell(full[0]), re(/Týden už máš splněný/, /This week is done/), 'the week says so (weekDone, ' + lang + ')');
    await scenario('2026-12-04', "add('2026-12-02', 'easy', 8, 3000, { planSessionId: 'plan-2026-12-03', completion: 'full', feel: 'asPlanned' });", lang);
    const doneOn = await t.js("(x => [x.status, x.session && x.session.doneOn])(T.derived().plan.weeks[0].days.find(x => x.date === '2026-12-03'))");
    t.equal(doneOn, ['done', '2026-12-02'], 'a session run a day early is done (' + lang + ')');
    t.match(await cell('2026-12-03'), re(/Zaběhnuto 2\. 12\./, /Done on 2 Dec/), 'and shown as done, not missed (' + lang + ')');
  }
  await t.exec("VeyvoUI.app.setLanguage('cs');");
  await t.setSize(1480, 940);

  // ------------------------------------------------------------ 23. the library of a 0.5 profile: by feel, the test locked with a reason
  await t.seed({ 'veyvo-state': t.ownerState() }, 'plan');
  await dayTo('2026-11-27');
  const lib23 = await t.exec("return { test: T.text('[data-tpl=\"test5k\"]'), book: !!T.$('[data-key=\"plan-tpl-plan:test5k\"]'), all: T.text('.plan-lib') };");
  t.match(lib23.test, /zamčený, dokud neodpovíš na 7 otázek o zdraví[\s\S]*Projít zdravotní otázky/, 'the 5 km test says why it is locked and what unlocks it');
  t.equal(lib23.book, false, 'and cannot be booked');
  t.ok(!/\d:\d\d\s*\/km|4:00|20:00/.test(lib23.all), 'no goal pace in the library before a score is accepted');

  // ------------------------------------------------------------ 24. plan setup after a break and with a fever: the test day comes from the planner
  const rested = JSON.parse(await bareState({ goalDistanceKm: 10, goalType: 'race', raceDate: '2027-03-14', days: [1, 3, 5, 6] }));
  for (let i = 0; i < 30; i++) rested.runHistory.push({ id: 'm-r' + i, source: 'manual', date: await t.js(`VeyvoRuns.addDays('2026-09-10', ${2 * i})`), startTime: null, type: 'easy', distance: 14, movingSeconds: 5000, effort: 3, note: '' });
  await t.seed({ 'veyvo-state': rested }, 'plan');
  await dayTo('2026-11-27');
  const toFirst = yes => t.exec(`VeyvoUI.app.dialogs.open('planSetup', { reason: 'onboarding' }); await T.wait(() => T.$('dialog[open] [data-key="ps-level:yes"]'), 3000, 'plan setup');
    T.click('dialog[open] [data-key="ps-level:yes"]'); T.input('dialog[open] [data-key="ps-weekly"]', '30'); T.input('dialog[open] [data-key="ps-longest"]', '12'); T.click('dialog[open] [data-key="ps-hours:lt5"]'); T.click('dialog[open] [data-key="ps-injury:no"]'); await T.sleep(60);
    for (let i = 0; i < 6 && !T.$('dialog[open] .ps-test'); i++) {
      for (const b of T.$$('dialog[open] [data-key^="ps-scr:"][data-key$=":no"]')) T.need('[data-key="' + b.dataset.key + '"]').click();
      if (${yes ? 'true' : 'false'} && T.$('dialog[open] [data-key="ps-scr:recentIllness:yes"]')) T.click('dialog[open] [data-key="ps-scr:recentIllness:yes"]');
      await T.sleep(60); T.click('dialog[open] [data-key="ps-next"]'); await T.sleep(200);
    }
    return { fixed: T.text('dialog[open] .ps-test-fixed'), days: T.$$('dialog[open] [data-key^="ps-test-day:"]').map(b => b.dataset.key.slice(12)), text: T.text('dialog[open] .ps-step') };`);
  const brk = await toFirst(false);
  t.ok(/Test přijde až později, v plánu je na/.test(brk.fixed) && !brk.days.length, 'after a 20-day break the test day is the planner\'s, later (' + brk.fixed.slice(0, 70) + ')');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.$('dialog[open] .ps-step-summary'), 3000, 'summary');`);
  t.match(await t.js("T.text('dialog[open] .ps-notes')"), /po návratu z pauzy/, 'the summary says why');
  await finishSetup();
  t.ok(await t.js("T.state().training.plan.test.sessionId.slice(5) > VeyvoPlanner.testWindow('2026-11-27').to && !!T.derived().plan.next"), 'the plan is made with that day, and the next session is an ordinary run');
  const running = JSON.parse(JSON.stringify(rested));
  for (let i = 0; i < 9; i++) running.runHistory.push(Object.assign({}, rested.runHistory[0], { id: 'm-now' + i, date: await t.js(`VeyvoRuns.addDays('2026-11-09', ${2 * i})`) }));
  await t.seed({ 'veyvo-state': running }, 'plan');
  const ill24 = await toFirst(true);
  t.ok(ill24.days.length > 0 && ill24.days[0] >= '2026-12-07', 'with a fever the test days start with the delayed plan (' + ill24.days[0] + ')');
  await t.exec(`T.click('dialog[open] [data-key="ps-next"]'); await T.wait(() => T.$('dialog[open] .ps-step-summary'), 3000, 'summary');`);
  await finishSetup();
  t.ok(await t.js("T.state().training.plan.startDate >= '2026-12-07' && T.state().training.plan.test.sessionId.slice(5) >= '2026-12-07'"), 'and the plan starts later');

  t.noErrors();
}, { timeout: 420000 });
