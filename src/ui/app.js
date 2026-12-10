/*
 * VeyvoUI.app - the VEYVO 0.4 runtime: state, derived data, navigation, dialogs, toasts, theme,
 * language, Strava background sync, updates, daily backups and the Android back button.
 * Full contract with examples: docs/ui-architecture.md.
 *
 *   app.start()                                   boot (ui/boot.js calls it once)
 *   app.state()                                   frozen v3 state snapshot (never mutate)
 *   app.update(draft => { ... }, { reason, toast, undo, render })
 *   app.update(s => VeyvoStore.addRun(s, input, { today: app.today() }), { toast: '…', undo: true })
 *   app.derived()                                 memoized per state version + today + locale; 0.6 adds training,
 *                                                 fitness, plan (materialized) / planError, proposals, readinessToday,
 *                                                 prediction, accuracy, nextSession.source 'plan', weekStrip[i].planSession
 *   app.plan.{ setGoal, setIntake, recordScreening, recordFirstMarathonAdvice, generate, create, createState,
 *              checkTestDate, acceptProposal, declineProposal, revertPaces, addOverride, removeOverride, archive, runFeedback, readiness }
 *                                                 plan engine actions (each one update() with toast + Undo)
 *   app.navigate('plan', { params })              page transition, title, nav, history
 *   app.pages.register(name, { title, render(container, ctx), actions?, eyebrow?, onLeave? })
 *   app.dialogs.register(name, { open(params, app) }) / app.dialogs.open(name, params) / .create({...})
 *   app.components.register(name, factory) / app.components.create(name, props)
 *   app.toast(message, { action: { label, run }, kind, duration })
 *   app.confirm({ title, body, confirmLabel, danger }) -> Promise<boolean>
 *   app.setTheme('dark' | 'light'), app.setLanguage('cs' | 'en'), app.t(key, params)
 *   app.strava.{ supported, status(), sync({ manual }), connect(secret), disconnect(), refresh() }
 *   app.updates.{ supported, status(), auto, mode, installMode, silentCapable, check(), install(), setAuto(on) }
 *                                                 install() is the next step: download a found version, ask for
 *                                                 the Android install permission once, install a ready one
 *   app.build                                     { channel: 'github' | 'play' | 'appstore', store } (VeyvoPlatform.build)
 *   app.on('state' | 'navigate' | 'today' | 'theme' | 'language' | 'strava' | 'updates' | 'backup' | 'dialog' | 'ready', cb) -> off
 */
(function (root) {
  'use strict';

  const UI = root.VeyvoUI = root.VeyvoUI || {};
  const dom = UI.dom, icons = UI.icons, motion = UI.motion, charts = UI.charts, fmt = UI.fmt;
  const h = dom.h, $ = dom.$, $$ = dom.$$;
  const doc = root.document;
  const Store = root.VeyvoStore, I18n = root.VeyvoI18n, Format = root.VeyvoFormat, Runs = root.VeyvoRuns;
  const Training = root.VeyvoTraining, Workouts = root.VeyvoWorkouts, Platform = root.VeyvoPlatform;

  // ================================================================ texts (namespace 'ui')
  const MESSAGES = {
    cs: {
      skip: 'Přeskočit na obsah',
      goal: '{distance} km pod {time}',
      goalDistance: 'Cíl {distance} km',
      goalFitness: 'Kondice',
      nav: {
        label: 'Hlavní navigace', home: 'Přehled', plan: 'Můj plán', progress: 'Výkonnost', nutrition: 'Před během',
        settings: 'Nastavení', log: 'Zapsat běh', more: 'Více', nextRun: 'Další běh:'
      },
      tab: { home: 'Přehled', plan: 'Plán', log: 'Zapsat', progress: 'Výkonnost', more: 'Více' },
      profile: { anonymous: 'Běžec', edit: 'Upravit profil a cíl' },
      theme: { toLight: 'Přepnout na světlý režim', toDark: 'Přepnout na tmavý režim' },
      dialog: { close: 'Zavřít' },
      toast: { close: 'Zavřít oznámení', undo: 'Vrátit', undone: 'Vráceno.' },
      confirm: { title: 'Opravdu pokračovat?' },
      strava: {
        name: 'Strava',
        connect: 'Připojit Stravu',
        syncing: 'Synchronizuji…',
        never: 'Zatím bez synchronizace',
        todayAt: 'dnes {time}',
        syncedAt: 'Synchronizováno {when}',
        errorShort: 'Strava: chyba',
        imported: { one: 'Ze Stravy přibyl {n} běh.', few: 'Ze Stravy přibyly {n} běhy.', many: 'Ze Stravy přibylo {n} běhu.', other: 'Ze Stravy přibylo {n} běhů.' },
        upToDate: 'Běhy ze Stravy jsou aktuální.',
        failed: 'Synchronizace Stravy se nezdařila: {message}',
        connectFailed: 'Stravu se nepodařilo připojit: {message}',
        connectedToast: 'Strava je připojená. Načítám běhy.',
        finishInBrowser: 'Dokonči přihlášení ke Stravě v prohlížeči.',
        disconnected: 'Strava je odpojená.'
      },
      updates: {
        ready: 'Verze {version} je stažená a připravená.',
        restart: 'Restartovat',
        available: 'Je dostupná nová verze {version}.',
        download: 'Stáhnout',
        downloadInstall: 'Stáhnout a nainstalovat',
        readyAuto: 'Verze {version} je připravená. Nainstaluje se sama, až VEYVO na chvíli opustíš.',
        readyTap: 'Verze {version} je připravená k instalaci.',
        install: 'Nainstalovat',
        installing: 'Instaluji verzi {version}. VEYVO se za chvíli zavře, pak ho znovu otevři.',
        updated: 'Aktualizováno na verzi {version}.',
        released: 'Vyšla verze {version}.',
        openRelease: 'Otevřít vydání',
        permission: {
          title: 'Povol instalaci aktualizací',
          body: 'Android se jednou zeptá, jestli VEYVO smí instalovat aplikace. V nastavení, které se otevře, zapni povolení pro VEYVO a vrať se zpět. Další verze se pak nainstalují samy.',
          bodyConfirm: 'Android se jednou zeptá, jestli VEYVO smí instalovat aplikace. V nastavení, které se otevře, zapni povolení pro VEYVO a vrať se zpět. Každou další verzi pak jen potvrdíš.',
          open: 'Otevřít nastavení',
          later: 'Teď ne',
          missing: 'Bez povolení se aktualizace nenainstaluje. Najdeš ji v Nastavení › Aktualizace.'
        }
      },
      backup: { failed: 'Denní zálohu se nepodařilo uložit: {message}' },
      boot: {
        safeStart: 'Spustit bez uložených dat',
        safeStartHint: 'Uložená data zůstanou v kopii v zařízení. Pak je obnovíš v Nastavení › Data › Automatické zálohy.'
      },
      errors: {
        pageFailed: 'Tuto stránku se nepodařilo zobrazit.',
        unknown: 'Něco se nepovedlo.',
        dialogMissing: 'Tato část ještě není hotová.',
        code: {
          auth_required: 'Strava odmítla uložené přihlášení (401). Připoj účet znovu.',
          strava_http: 'Strava odpověděla chybou {status}. Zkus to později.'
        }
      },
      more: { title: 'Více', darkMode: 'Tmavý režim', language: 'Jazyk', profile: 'Profil a cíl' },
      stub: { title: 'Tato stránka se připravuje', text: 'Obsah sem doplní další krok vývoje verze 0.4.' },
      shortcut: { log: 'Zkratka N' }
    },
    en: {
      skip: 'Skip to content',
      goal: '{distance} km under {time}',
      goalDistance: 'Goal {distance} km',
      goalFitness: 'Get fitter',
      nav: {
        label: 'Main navigation', home: 'Overview', plan: 'My plan', progress: 'Progress', nutrition: 'Before the run',
        settings: 'Settings', log: 'Log a run', more: 'More', nextRun: 'Next run:'
      },
      tab: { home: 'Overview', plan: 'Plan', log: 'Log', progress: 'Progress', more: 'More' },
      profile: { anonymous: 'Runner', edit: 'Edit profile and goal' },
      theme: { toLight: 'Switch to light mode', toDark: 'Switch to dark mode' },
      dialog: { close: 'Close' },
      toast: { close: 'Dismiss notification', undo: 'Undo', undone: 'Undone.' },
      confirm: { title: 'Are you sure?' },
      strava: {
        name: 'Strava',
        connect: 'Connect Strava',
        syncing: 'Syncing…',
        never: 'Not synced yet',
        todayAt: 'today {time}',
        syncedAt: 'Synced {when}',
        errorShort: 'Strava: error',
        imported: { one: '{n} new run from Strava.', other: '{n} new runs from Strava.' },
        upToDate: 'Strava runs are up to date.',
        failed: 'Strava sync failed: {message}',
        connectFailed: 'Strava could not be connected: {message}',
        connectedToast: 'Strava is connected. Loading runs.',
        finishInBrowser: 'Finish the Strava sign-in in your browser.',
        disconnected: 'Strava is disconnected.'
      },
      updates: {
        ready: 'Version {version} is downloaded and ready.',
        restart: 'Restart',
        available: 'Version {version} is available.',
        download: 'Download',
        downloadInstall: 'Download and install',
        readyAuto: 'Version {version} is ready. It installs on its own once you leave VEYVO for a while.',
        readyTap: 'Version {version} is ready to install.',
        install: 'Install',
        installing: 'Installing version {version}. VEYVO closes in a moment; open it again afterwards.',
        updated: 'Updated to version {version}.',
        released: 'Version {version} is out.',
        openRelease: 'Open the release',
        permission: {
          title: 'Allow updates to install',
          body: 'Android asks once whether VEYVO may install apps. In the settings that open next, turn on the permission for VEYVO and come back. Later versions then install on their own.',
          bodyConfirm: 'Android asks once whether VEYVO may install apps. In the settings that open next, turn on the permission for VEYVO and come back. After that you only confirm each new version.',
          open: 'Open settings',
          later: 'Not now',
          missing: 'Without the permission the update cannot install. You will find it in Settings › Updates.'
        }
      },
      backup: { failed: 'The daily backup could not be saved: {message}' },
      boot: {
        safeStart: 'Start without the saved data',
        safeStartHint: 'The saved data stays in a copy on this device. You can then restore it in Settings › Data › Automatic backups.'
      },
      errors: {
        pageFailed: 'This page could not be shown.',
        unknown: 'Something went wrong.',
        dialogMissing: 'This part is not ready yet.',
        code: {
          auth_required: 'Strava rejected the saved sign-in (401). Connect the account again.',
          strava_http: 'Strava answered with error {status}. Try again later.'
        }
      },
      more: { title: 'More', darkMode: 'Dark mode', language: 'Language', profile: 'Profile and goal' },
      stub: { title: 'This page is being built', text: 'The next 0.4 development step fills it in.' },
      shortcut: { log: 'Shortcut N' }
    }
  };
  I18n.register('ui', MESSAGES);

  /** t(key, params): VeyvoI18n.t + Czech typography (non-breaking spaces). Use it for every visible string. */
  function t(key, params) { return fmt.typo(I18n.t(key, params)); }

  // ================================================================ internals
  let state = null;
  let version = 0;
  let started = false, ready = false;
  let todayKey = null, todayOverride = null;
  let currentPage = null, pageParams = null;
  let derivedCache = null;
  let loadReport = null;
  let midnightTimer = null;
  let lastSaveAt = 0;         // Date.now() of the last successful Store.save (an Android install waits for the flush)
  const pages = new Map();
  const dialogDefs = new Map();
  const componentDefs = new Map();
  const actionDefs = new Map();
  const listeners = new Map();
  const dialogStack = [];
  const els = {};
  const mqPhone = root.matchMedia ? root.matchMedia('(max-width: 760px)') : { matches: false, addEventListener() {} };
  const mqRail = root.matchMedia ? root.matchMedia('(max-width: 960px) and (min-width: 761px)') : { matches: false, addEventListener() {} };

  const memory = new Map();
  const storage = (function () {
    try { const s = root.localStorage; s.getItem('veyvo-probe'); return s; } catch (e) {
      return { getItem: k => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)), removeItem: k => memory.delete(k) };
    }
  })();
  function readLS(key) { try { return storage.getItem(key); } catch (e) { return null; } }
  function writeLS(key, value) { try { storage.setItem(key, value); } catch (e) { /* storage full: not critical here */ } }
  function removeLS(key) { try { storage.removeItem(key); } catch (e) { /* storage unavailable */ } }

  function emit(type, detail) {
    (listeners.get(type) || []).slice().forEach(cb => { try { cb(detail); } catch (err) { console.error('VeyvoUI.app listener', type, err); } });
  }
  function on(type, cb) {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(cb);
    return () => { const list = listeners.get(type) || []; const i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); };
  }
  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      Object.keys(value).forEach(k => deepFreeze(value[k]));
    }
    return value;
  }
  const clone = value => JSON.parse(JSON.stringify(value));
  function errorText(err) {
    if (err && err.code && I18n.has('platform.error.' + err.code)) return t('platform.error.' + err.code);
    if (err && err.code && I18n.has('ui.errors.code.' + err.code)) {
      const status = /\((\d{3})\)/.exec(String(err.message || ''));
      return t('ui.errors.code.' + err.code, { status: status ? status[1] : '–' });
    }
    const message = err && (err.message || (typeof err === 'string' ? err : ''));
    return String(message || t('ui.errors.unknown')).replace(/^\[[a-z_]+\]\s*/i, '');
  }

  // ================================================================ today
  function computeToday() { return todayOverride || Format.toDateKey(new Date()); }
  function scheduleMidnight() {
    clearTimeout(midnightTimer);
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    midnightTimer = setTimeout(checkToday, Math.min(next - now, 2147483000));
  }
  function checkToday() {
    if (ready) maybeCheckUpdates();
    const key = computeToday();
    if (key !== todayKey) {
      todayKey = key;
      derivedCache = null;
      emit('today', key);
      renderAll({ animate: false, reason: 'date' });
      maybeBackup();
    }
    scheduleMidnight();
  }

  // ================================================================ derived data
  function findLast(list, test) { for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return list[i]; return null; }

  /** computeDerived(state, today): every derived field (docs/ui-architecture.md section 4), pure. */
  function computeDerived(s, today) {
    const profile = s.profile, locale = I18n.getLocale();
    // runs: each real run once (a run logged twice counts once), what the statistics and the engine read;
    // allRuns / runsDesc: every record of the log; duplicates: { id that does not count: id that does }.
    const allRuns = Runs.sortRuns(s.runHistory);
    const dup = Runs.duplicateRuns(allRuns);
    const runs = Runs.countedRuns(allRuns, dup);
    const pastRuns = runs.filter(r => r.date <= today);
    const latestRun = pastRuns.length ? pastRuns[pastRuns.length - 1] : (runs.length ? runs[runs.length - 1] : null);
    // Baseline for the engine's easy pace: the latest 5 km test, else the latest 5 km effort - only runs
    // the engine accepts as a 5 km reference (VeyvoRuns.isFiveKAttempt: 4.95-5.2 km, plausible pace).
    const baselineRun = findLast(runs, r => r.type === 'test5k' && Runs.isFiveKAttempt(r)) || findLast(runs, r => Runs.isFiveKAttempt(r));
    let nextRun = latestRun ? Training.nextRunAfterRun(latestRun, profile.days, today, baselineRun) : null;
    // The engine always plans from tomorrow on. Keep today in play until a run is logged today:
    // evaluated as of yesterday, a run that lands on today is today's run (home, plan and the nav
    // badge then all say "Dnes"). A return after a break already starts today.
    if (latestRun && latestRun.date < today && nextRun && nextRun.kind !== 'rest' && nextRun.date !== today) {
      const asOfYesterday = Training.nextRunAfterRun(latestRun, profile.days, Runs.addDays(today, -1), baselineRun);
      if (asOfYesterday && asOfYesterday.kind !== 'rest' && asOfYesterday.date === today) nextRun = asOfYesterday;
    }
    const records = Runs.records(runs);
    const goal = Runs.goalProgress(profile, runs);
    const recoveryToday = s.recoveryLogs.find(l => l.date === today) || null;
    // Same rule as 0.3 (journal.js renderRecovery): fatigue >= 8 or soreness >= 7 -> rest first.
    const recoveryAdvice = recoveryToday && ((recoveryToday.fatigue || 0) >= 8 || (recoveryToday.soreness || 0) >= 7)
      ? { code: 'rest', fatigue: recoveryToday.fatigue, soreness: recoveryToday.soreness } : null;
    // ---- 0.6 plan engine (docs/plan-engine.md §7.4). A throw in VeyvoFitness or VeyvoPlanner never
    // bricks the app: the field becomes null with a code in fitnessError / planError.
    const Fitness = root.VeyvoFitness, Planner = root.VeyvoPlanner;
    const training = trainingOf(s);
    let fitness = null, fitnessError = null;
    if (Fitness && typeof Fitness.assess === 'function') {
      try { fitness = Fitness.assess({ runs, profile, training, today }) || null; } catch (err) {
        fitnessError = 'fitness-failed';
        console.error('VeyvoUI.app: VeyvoFitness.assess failed', err);
      }
    }
    const storedPlan = training.plan && training.plan.status === 'active' ? training.plan : null;
    let plan = null, planError = null, planCheck = null;
    if (storedPlan) {
      if (!Planner || typeof Planner.materialize !== 'function') planError = 'planner-missing';
      else {
        try {
          plan = Planner.materialize({
            plan: storedPlan, assessment: fitness, runs, training, profile, recoveryLogs: s.recoveryLogs,
            plannedWorkouts: s.plannedWorkouts || [], today, locale
          }) || null;
        } catch (err) {
          plan = null;
          planError = 'planner-failed';
          console.error('VeyvoUI.app: VeyvoPlanner.materialize failed', err);
        }
        // runtime guard: the hard rules the planner promises (violations are reported, the plan still shows)
        if (plan && typeof Planner.validatePlan === 'function') {
          try { planCheck = Planner.validatePlan(plan, { runs }); } catch (err) { planCheck = null; }
        }
      }
    }
    let proposals = [];
    if (Planner && typeof Planner.proposals === 'function' && fitness) {
      try {
        const declined = new Set(training.dismissed.map(x => x.key));
        const list = Planner.proposals({ assessment: fitness, training, runs, plan: storedPlan, materialized: plan, recoveryLogs: s.recoveryLogs, today });
        proposals = (Array.isArray(list) ? list : []).filter(p => p && typeof p.key === 'string' && !declined.has(p.key));
      } catch (err) {
        proposals = [];
        planError = planError || 'proposals-failed';
        console.error('VeyvoUI.app: VeyvoPlanner.proposals failed', err);
      }
    }
    const sessionToday = plan && plan.today && plan.today.date === today ? plan.today : null;
    let readinessToday = null;
    if (Planner && typeof Planner.readiness === 'function' && (sessionToday || recoveryToday)) {
      try { readinessToday = Planner.readiness({ recoveryLogs: s.recoveryLogs, runs, today, session: sessionToday, assessment: fitness, safety: training.safety }) || null; } catch (err) {
        readinessToday = null;
        console.error('VeyvoUI.app: VeyvoPlanner.readiness failed', err);
      }
    }
    // Health answers as of today, and whether an all-out 5 km may be offered at all (§14.4).
    const safety = safetyOf(training.safety, today);
    let testAdvice = null;
    if (Planner && typeof Planner.testAdvice === 'function') {
      try {
        testAdvice = Planner.testAdvice({ assessment: fitness, training, plan: storedPlan, materialized: plan, runs, recoveryLogs: s.recoveryLogs, today }) || null;
      } catch (err) {
        testAdvice = null;
        console.error('VeyvoUI.app: VeyvoPlanner.testAdvice failed', err);
      }
    }
    // After a "yes" in the health questions (or while a pain stops the plan) no finish-time prediction and no "goal is realistic": neither may
    // read as encouragement to race. The engine below and the bookkeeping keep the full assessment.
    const predictionHidden = safety.doctor || !!(plan && plan.health && plan.health.state === 'stop');
    const shownFitness = predictionHidden && fitness ? Object.assign({}, fitness, { goal: null, predictions: {}, realism: null }) : fitness;
    const prediction = shownFitness && shownFitness.goal ? shownFitness.goal : null;
    const accuracy = accuracyOf(training.predictions);

    // Paces (Workouts.library shape): from the last accepted fitness score (current performance, never the
    // goal). Until one is accepted everything runs by feel (null), also for a 0.5 profile with a goal time.
    let paces = null;
    if (fitness && fitness.accepted && fitness.zones && Fitness && typeof Fitness.legacyPaces === 'function') {
      try { paces = Fitness.legacyPaces(fitness.zones, { targetSeconds: profile.goalDistanceKm === 5 ? profile.targetSeconds : null }) || null; } catch (err) {
        paces = null;
        console.error('VeyvoUI.app: VeyvoFitness.legacyPaces failed', err);
      }
    }
    // Only for "about 50 min" estimates of sessions run by feel: the runner's own best 5 km, never the goal, and
    // never shown as a target.
    const estimatePaces = paces ? null : Workouts.derivePaces({ best5kSeconds: records.fastest5k ? records.fastest5k.value : null, targetSeconds: null });
    const library = Workouts.library(paces, { locale });
    const planned = (s.plannedWorkouts || []).map(p => {
      const template = library.find(tpl => tpl.id === p.templateId) || null;
      return Object.assign({}, p, { template, workout: template ? datedWorkout(template.workout, p.date) : null });
    });
    const plannedForNext = nextRun && nextRun.date ? planned.find(p => p.date === nextRun.date && p.workout) : null;
    const nextWorkout = plannedForNext ? plannedForNext.workout : (nextRun ? Workouts.fromNextRun(nextRun, profile, { locale }) : null);
    // nextSession: the next thing to do, whichever comes first - a scheduled library session from
    // today on (on a day without a logged run), else the active plan's session, else the engine's run.
    // The runner's own booking wins a tie (priority: booked library session > plan > engine).
    const runDates = new Set(runs.map(r => r.date));
    // While the plan says stop (a pain that does not go away) nothing is offered; on an ill day nothing for today.
    const healthState = plan && plan.health ? plan.health.state : null;
    const stopped = healthState === 'stop';
    const painRest = healthState === 'pain' && plan.health.code === 'painSevere';      // three days off after a severe pain
    const restToday = stopped || healthState === 'ill' || painRest;
    const upcoming = stopped ? null : planned.find(p => p.workout && (restToday ? p.date > today : p.date >= today) && !runDates.has(p.date)) || null;
    const planNext = plan && !stopped ? [plan.today, plan.next].find(x => x && x.date && x.workout && x.date >= today && !runDates.has(x.date)) || null : null;
    const engineDate = !restToday && nextRun && nextRun.kind !== 'rest' && nextRun.date ? nextRun.date : null;
    let nextSession = null;
    if (planNext) {
      if (upcoming && upcoming.date <= planNext.date) nextSession = { source: 'planned', date: upcoming.date, templateId: upcoming.templateId, planned: upcoming, workout: upcoming.workout };
      else nextSession = { source: 'plan', date: planNext.date, templateId: null, planned: null, session: planNext, workout: planNext.workout };
    } else if (upcoming && (!engineDate || upcoming.date <= engineDate)) nextSession = { source: 'planned', date: upcoming.date, templateId: upcoming.templateId, planned: upcoming, workout: upcoming.workout };
    else if (engineDate && nextWorkout) nextSession = { source: 'engine', date: engineDate, templateId: plannedForNext ? plannedForNext.templateId : null, planned: plannedForNext, workout: nextWorkout };
    const planSessions = new Map();
    if (plan && Array.isArray(plan.weeks)) {
      // the pre-week (a first test before startDate) and the post-race days are plan days too
      const blocks = [plan.pre].concat(plan.weeks, [plan.postRace]);
      for (const block of blocks) for (const day of (block && block.days) || []) if (day && day.session && day.date) planSessions.set(day.date, day.session);
    }
    const weekStrip = Runs.weekStrip(runs, { todayKey: today, profile, nextRun }).map(day => {
      const p = planned.find(x => x.date === day.date);
      const withPlan = Object.assign({}, day, { planSession: planSessions.get(day.date) || null });
      return p ? Object.assign(withPlan, { plannedWorkout: p }) : withPlan;
    });
    return {
      today, locale, profile,
      runs, allRuns, runsDesc: allRuns.slice().reverse(), duplicates: Object.fromEntries(dup), hasRuns: runs.length > 0,
      latestRun, baselineRun,
      totals: Runs.totals(runs),
      last7: Runs.lastNDays(runs, today, 7),
      weekly: Runs.weeklyTotals(runs, today, 12),
      goal, records,
      notes: Runs.runNotes(runs, profile),
      milestones: Runs.milestones(runs, profile),
      legacyMilestones: s.legacyMilestones,
      streak: Runs.currentStreakWeeks(runs, today, profile),
      nextRun, nextWorkout, nextSession, planned, weekStrip,
      recoveryToday, recoveryAdvice,
      paces, estimatePaces, library,
      // 0.6 plan engine
      training, fitness: shownFitness, predictionHidden, fitnessError, plan, planError, planCheck, proposals, readinessToday, prediction, accuracy,
      safety, testAdvice
    };
  }

  /**
   * safetyOf(training.safety, today) -> { answered, valid, cleared, expired, yes: [question ids], doctor, intensity }:
   * the health answers as of today (docs/plan-engine.md §8, §14.4). doctor: show the persistent "talk to a doctor"
   * note; intensity: 'full' | 'moderate' | 'easy'.
   */
  function safetyOf(safety, today) {
    const P = root.VeyvoPlanner;
    const out = { answered: false, valid: false, cleared: false, expired: false, yes: [], doctor: false, intensity: 'moderate' };
    if (!P || typeof P.screeningStatus !== 'function') return out;
    try {
      Object.assign(out, P.screeningStatus(safety, today));
      out.yes = P.screeningYes ? P.screeningYes(safety) : [];
      out.intensity = P.intensityLevel ? P.intensityLevel(safety, today) : out.cleared ? 'full' : 'moderate';
    } catch (err) { console.error('VeyvoUI.app: the health answers could not be read', err); }
    out.doctor = !out.cleared && out.yes.length > 0;
    return out;
  }

  /** state.training when it has the v3 shape (VeyvoStore.normalizeTraining), else the default subtree. */
  function trainingOf(s) {
    const raw = s && s.training;
    try {
      if (typeof Store.normalizeTraining === 'function') return Store.normalizeTraining(raw, null);
    } catch (err) { console.error('VeyvoUI.app: training could not be read', err); }
    return typeof Store.DEFAULT_TRAINING === 'function' ? Store.DEFAULT_TRAINING()
      : { intake: {}, safety: { screening: null, firstMarathonAdvice: null }, plan: null, history: [], fitness: [], dismissed: [], overrides: [], predictions: [] };
  }

  const median = list => {
    if (!list.length) return null;
    const a = list.slice().sort((x, y) => x - y), m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const meanOf = list => (list.length ? list.reduce((x, y) => x + y, 0) / list.length : null);
  /**
   * accuracyOf(predictions) -> { n, mape, medianBias, coverage50, coverage80, shadow, entries }: how
   * the frozen predictions did against the races (docs/plan-engine.md §7.3). Only honest entries
   * (frozen before the race, late false) count in the metrics; entries lists every one with a result.
   *   mape: mean |actual − predicted| / actual in %; medianBias: median (actual / predicted − 1) in %
   *   (positive = slower than predicted); coverage50/80: share of results inside the 50 % / 80 % range;
   *   shadow: the same MAPE for the Riegel 1.06 and Daniels–Gilbert shadow predictors (null when unknown).
   * All metrics are null while n is 0.
   */
  function accuracyOf(predictions) {
    const list = (Array.isArray(predictions) ? predictions : []).filter(e => e && e.result && Number.isFinite(e.result.seconds) && Number.isFinite(e.seconds) && e.seconds > 0);
    const entries = list.map(e => {
      const actual = e.result.seconds;
      const inRange = range => Array.isArray(range) && actual >= range[0] && actual <= range[1];
      return {
        id: e.id, raceDate: e.raceDate, meters: e.meters, predicted: e.seconds, actual, late: e.late === true,
        residual: Number.isFinite(e.result.residual) ? e.result.residual : Math.log(actual / e.seconds),
        errorPct: (actual / e.seconds - 1) * 100, in50: inRange(e.p50), in80: inRange(e.p80), runId: e.result.runId
      };
    });
    const honest = list.filter(e => e.late !== true);
    const n = honest.length;
    const ape = (pred, e) => (Number.isFinite(pred) && pred > 0 ? Math.abs(e.result.seconds - pred) / e.result.seconds * 100 : null);
    const shadowMape = key => {
      const values = honest.map(e => ape(e.shadow && e.shadow[key], e)).filter(v => v !== null);
      return values.length ? meanOf(values) : null;
    };
    const honestEntries = entries.filter(e => !e.late);
    return {
      n,
      mape: n ? meanOf(honest.map(e => ape(e.seconds, e))) : null,
      medianBias: n ? median(honestEntries.map(e => e.errorPct)) : null,
      coverage50: n ? honestEntries.filter(e => e.in50).length / n : null,
      coverage80: n ? honestEntries.filter(e => e.in80).length / n : null,
      shadow: { riegel106: n ? shadowMape('riegel106') : null, danielsGilbert: n ? shadowMape('danielsGilbert') : null },
      entries
    };
  }

  // ================================================================ prediction bookkeeping (frozen before the race)
  const TUNE_UP_METERS = { 10000: 5000, 21097.5: 10000, 42195: 21097.5 }; // PARAMS.tuneUp (docs/plan-engine.md §5.2)
  const RACE_MATCH = { days: 3, tolerance: 0.03 };
  const DUE_DAYS = 7;
  const NEAR_DAYS = 30;

  /**
   * The result of a frozen prediction from the runs: VeyvoPlanner.matchRaceResult when loaded (one rule for
   * the planner and the bookkeeping), else the same rule here. null while no race run matches. Only runs
   * near the race, linked to it or already its result are looked at (a season of entries x years of runs).
   */
  function matchResult(entry, runs, today) {
    const from = Runs.addDays(entry.raceDate, -NEAR_DAYS), to = Runs.addDays(entry.raceDate, NEAR_DAYS);
    const linked = 'plan-' + entry.raceDate, known = entry.result ? entry.result.runId : null;
    const near = runs.filter(r => (r.date >= from && r.date <= to) || r.planSessionId === linked || (known !== null && r.id === known));
    const P = root.VeyvoPlanner;
    if (P && typeof P.matchRaceResult === 'function') return P.matchRaceResult(entry, near, { today }) || null;
    const run = raceRunFor(near, entry.raceDate, entry.meters);
    return run ? resultOf(run, entry) : null;
  }
  const RESULT_KEYS = ['runId', 'seconds', 'residual', 'course', 'allOut'];
  function sameResult(a, b) {
    if (!a || !b) return !a && !b;
    return RESULT_KEYS.every(k => (a[k] === undefined ? null : a[k]) === (b[k] === undefined ? null : b[k]));
  }
  /** The run that is this race's result: linked by planSessionId, else a 'race' within ±3 days at ±3 % of the distance. */
  function raceRunFor(runs, raceDate, meters) {
    const near = r => Math.abs(r.distance * 1000 - meters) <= meters * RACE_MATCH.tolerance;
    const linked = runs.find(r => r.planSessionId === 'plan-' + raceDate && r.movingSeconds > 0 && near(r));
    if (linked) return linked;
    let best = null, bestGap = Infinity;
    for (const r of runs) {
      if (r.type !== 'race' || !Runs.isDateKey(r.date) || !(r.movingSeconds > 0)) continue;
      const gap = Math.abs(Runs.daysBetween(raceDate, r.date));
      if (gap > RACE_MATCH.days || !near(r)) continue;
      if (gap < bestGap) { best = r; bestGap = gap; }
    }
    return best;
  }
  function resultOf(run, entry) {
    return {
      runId: run.id, seconds: run.movingSeconds, residual: Math.log(run.movingSeconds / entry.seconds),
      course: ['fast', 'normal', 'hard', 'very'].indexOf(run.course) >= 0 ? run.course : null,
      allOut: typeof run.allOut === 'boolean' ? run.allOut : null
    };
  }
  /** Race days of the active plan: the goal race and the tune-up races (from the materialized sessions). */
  function raceEventsOf(storedPlan, materialized) {
    const out = [];
    const g = storedPlan.goal || {};
    if (g.type === 'race' && Runs.isDateKey(g.raceDate) && g.meters > 0) out.push({ kind: 'race', raceDate: g.raceDate, meters: g.meters });
    for (const week of (materialized && materialized.weeks) || []) {
      for (const day of (week && week.days) || []) {
        const sn = day && day.session;
        if (!sn || sn.type !== 'tuneUp' || !Runs.isDateKey(sn.date)) continue;
        const p = sn.params || {};
        const meters = [p.meters, p.distanceM, p.distanceMeters].find(v => Number.isFinite(v) && v > 0) || TUNE_UP_METERS[g.meters];
        if (meters && !out.some(e => e.raceDate === sn.date)) out.push({ kind: 'tuneUp', raceDate: sn.date, meters });
      }
    }
    return out;
  }

  /**
   * predictionsDue(state, today, { materialized }?) -> { freeze: [PredictionLogEntry], attach: [{ id, result }] }.
   * Pure. For each race and tune-up race of the active plan with raceDate − 7 <= today and no entry
   * yet, a frozen VeyvoFitness.freezeRecord (assessed from the runs before the race; late: true when
   * the result is already logged or the race is over). The result of every entry is matched again each
   * time (linked by planSessionId, else a 'race' within ±3 days at ±3 % of the distance): attach has the
   * entries whose result differs from the stored one - a run logged, corrected, or a better match - and
   * { id, result: null } when the run is gone or no longer is that race. A passed race with no logged
   * run gets no entry.
   */
  function predictionsDue(s, today, options) {
    const out = { freeze: [], attach: [] };
    if (!s || !Runs.isDateKey(today)) return out;
    const Fitness = root.VeyvoFitness, Planner = root.VeyvoPlanner;
    const training = trainingOf(s);
    const runs = Runs.countedRuns(Array.isArray(s.runHistory) ? s.runHistory : []);
    for (const entry of training.predictions) {
      const result = matchResult(entry, runs, today);
      if (!sameResult(entry.result, result)) out.attach.push({ id: entry.id, result });
    }
    const storedPlan = training.plan && training.plan.status === 'active' ? training.plan : null;
    if (!storedPlan || !Fitness || typeof Fitness.freezeRecord !== 'function' || typeof Fitness.assess !== 'function') return out;
    let materialized = options && options.materialized !== undefined ? options.materialized : null;
    if (!materialized && Planner && typeof Planner.materialize === 'function') {
      try {
        const assessment = Fitness.assess({ runs, profile: s.profile, training, today });
        materialized = Planner.materialize({ plan: storedPlan, assessment, runs, training, profile: s.profile, recoveryLogs: s.recoveryLogs || [], plannedWorkouts: s.plannedWorkouts || [], today, locale: I18n.getLocale() });
      } catch (err) { materialized = null; }
    }
    if (safetyOf(training.safety, today).doctor) return out; // no new finish-time prediction after a "yes"
    const have = new Set(training.predictions.map(e => e.id));
    for (const ev of raceEventsOf(storedPlan, materialized)) {
      const id = ev.raceDate + '|' + ev.meters;
      if (have.has(id) || Runs.addDays(ev.raceDate, -DUE_DAYS) > today) continue;
      const ran = matchResult({ raceDate: ev.raceDate, meters: ev.meters, seconds: 1, result: null }, runs, today) !== null;
      if (ev.raceDate < today && !ran) continue;
      const asOf = ev.raceDate < today ? ev.raceDate : today;
      const assessment = Fitness.assess({ runs, profile: s.profile, training, today: asOf });
      const entry = Fitness.freezeRecord({ assessment, goal: { meters: ev.meters }, raceDate: ev.raceDate, today, rulesVersion: storedPlan.rulesVersion, late: ran || ev.raceDate < today });
      if (!entry) continue;
      have.add(entry.id);
      out.freeze.push(entry);
      const result = ran ? matchResult(entry, runs, today) : null;
      if (result) out.attach.push({ id: entry.id, result });
    }
    return out;
  }

  let freezeTimer = null;
  /** Writes what predictionsDue finds (render: 'shell', no toast, no undo: bookkeeping). */
  function maybeFreezePredictions() {
    clearTimeout(freezeTimer);
    freezeTimer = null;
    if (!state || !todayKey || typeof Store.freezePrediction !== 'function') return;
    let due;
    try {
      const d = derived();
      due = predictionsDue(state, todayKey, { materialized: d.plan });
    } catch (err) { console.error('VeyvoUI.app: predictionsDue failed', err); return; }
    if (!due.freeze.length && !due.attach.length) return;
    update(s => {
      let next = s;
      for (const entry of due.freeze) { const r = Store.freezePrediction(next, entry); if (r.ok) next = r.state; }
      for (const a of due.attach) { const r = Store.attachPredictionResult(next, a.id, a.result); if (r.ok) next = r.state; }
      return next === s ? false : next;
    }, { reason: 'predictions', render: 'shell' });
  }
  function scheduleFreeze() {
    clearTimeout(freezeTimer);
    freezeTimer = setTimeout(maybeFreezePredictions, 400);
  }
  function datedWorkout(workout, date) {
    const copy = clone(workout);
    copy.id = workout.id + '-' + date;
    copy.date = date;
    return copy;
  }
  /** derived(): memoized per state version, today and locale. Frozen; never mutate. */
  function derived() {
    const key = version + '|' + todayKey + '|' + I18n.getLocale();
    if (derivedCache && derivedCache.key === key) return derivedCache.value;
    const value = deepFreeze(computeDerived(state, todayKey));
    derivedCache = { key, value };
    return value;
  }

  // ================================================================ state updates
  /**
   * update(mutator, { reason, toast, toastKind, undo, render }) -> { ok, state, prev, result, errors? }
   * mutator(draft) may: mutate the draft (a deep copy); return a whole v3 state; return a VeyvoStore
   * edit result ({ ok, state, undo, errors }) - ok:false aborts and returns its errors; or return false
   * to cancel. Then: save (VeyvoStore.save) -> daily backup -> derived recomputed -> shell + current
   * page re-rendered without entrance animations (render: 'shell' re-renders only the shell, false
   * nothing) -> 'state' event -> optional toast; undo: true adds an Undo action (VeyvoStore undo token
   * when the result carries one, otherwise the previous snapshot).
   * 0.9.2: rebaseToast: 'caller' - a caller that shows its own toast right after (an import, a delete) gets the plan's
   * lift or revert back as { rebased: { kind, message, action } } and the merged undo token as `undo`, and adds them
   * to its toast; otherwise its toast would replace the plan's at once.
   */
  function update(mutator, options) {
    const o = options || {};
    if (!state) throw new Error('VeyvoUI.app.update before start()');
    const prev = state;
    const draft = clone(prev);
    let result;
    try { result = mutator(draft); } catch (err) {
      console.error('VeyvoUI.app.update', err);
      toast(t('ui.errors.unknown'), { kind: 'error' });
      return { ok: false, error: err, state: prev };
    }
    if (result === false) return { ok: false, cancelled: true, state: prev };
    let next = draft, undoToken = null;
    if (result && typeof result === 'object') {
      if (result.schemaVersion === Store.SCHEMA_VERSION) next = result;
      else if ('ok' in result && 'state' in result) {
        if (!result.ok) return { ok: false, errors: result.errors || [], result, state: prev };
        next = result.state;
        undoToken = result.undo || null;
      }
    }
    // 0.9.1: a run that shows more than the plan was made from lifts its coming weeks (VeyvoPlanner.rebaseFromRuns)
    let rebased = null;
    if (REBASE_REASONS.has(o.reason)) {
      rebased = rebaseFromRuns(next);
      if (rebased) {
        next = rebased.state;
        if (undoToken) {
          const flat = u => (u.op === 'batch' && Array.isArray(u.steps) ? u.steps : [u]);
          undoToken = { op: 'batch', steps: flat(undoToken).concat(flat(rebased.undo)) };
        }
      }
    }
    // one toast: the lift's text joins the change's own toast (and its Undo, which takes both back); a change without
    // one (a new run, an import) gets the lift's toast with an Undo of the lift alone
    let co = o;
    const shown = rebased && rebased.kind !== 'update';
    const msg = shown ? t(rebased.kind === 'revert' ? 'store.notice.planRebaseReverted' : 'store.notice.planRebased', { km: fmtKm(rebased.toKm) }) : null;
    const byCaller = o.rebaseToast === 'caller';
    if (shown && !byCaller && (o.toast || o.undo)) co = Object.assign({}, o, { toast: (o.toast ? o.toast + ' ' : '') + msg, toastKind: 'info' });
    const done = commit(next, co, prev, undoToken);
    if (!done.ok) return { ok: false, saved: false, error: done.error, errors: [done.error], result, state: prev };
    const action = shown ? rebaseUndoAction(rebased) : null;
    if (shown && !byCaller && co === o) toast(msg, { kind: 'info', duration: 10000, action });
    return { ok: true, state, prev, result, undo: undoToken,
      rebased: rebased ? { kind: rebased.kind, fromKm: rebased.fromKm, toKm: rebased.toKm, message: msg, action } : null };
  }
  /**
   * The Undo of a lift or a revert alone. An undone lift is not offered again for PARAMS.rebase.dismissDays; an undone
   * revert settles the lift on the runs as they are now, so the next sync does not take it back again.
   */
  function rebaseUndoAction(rebased) {
    const planId = rebased.planId;
    return { label: t('ui.toast.undo'), run: () => update(s => {
      const r = Store.applyUndo(s, rebased.undo);
      if (!r || !r.ok) return r;
      if (rebased.kind === 'lift') return typeof Store.declineProposal === 'function' ? Store.declineProposal(r.state, 'rebase:' + planId, { today: todayKey }) : r;
      const P = root.VeyvoPlanner, plan = trainingOf(r.state).plan;
      if (!P || typeof P.settleRebase !== 'function' || !plan) return r;
      const settled = Store.updatePlan(r.state, P.settleRebase(plan, Runs.countedRuns(r.state.runHistory)), { today: todayKey });
      return settled && settled.ok ? { ok: true, state: settled.state } : r;
    }, { reason: 'undo', toast: t('ui.toast.undone') }) };
  }

  const REBASE_REASONS = new Set(['run-add', 'run-edit', 'run-delete', 'run-effort', 'run-feedback', 'run-merge', 'run-separate', 'strava-sync', 'strava-restore',
    'health-import', 'health-restore', 'account-merge', 'backup-merge']);
  /** The state with the plan lifted by the runs logged since it was made, or null (nothing to lift, or no planner). */
  function rebaseFromRuns(s) {
    const P = root.VeyvoPlanner;
    if (!P || typeof P.rebaseFromRuns !== 'function' || typeof Store.updatePlan !== 'function') return null;
    try {
      const tr = trainingOf(s);
      if (!tr.plan) return null;
      const rb = P.rebaseFromRuns(tr.plan, generateInput(s, { today: todayKey, training: tr }));
      if (!rb) return null;
      const r = Store.updatePlan(s, rb.plan, { today: todayKey });
      if (!r || !r.ok || !r.undo) return null;
      return { state: r.state, undo: r.undo, kind: rb.kind, fromKm: rb.fromKm, toKm: rb.toKm, planId: tr.plan.id };
    } catch (err) {
      console.error('VeyvoUI.app: the plan could not follow the runs', err);
      return null;
    }
  }
  const fmtKm = km => {
    const n = Math.round(km);
    try { return Format && typeof Format.number === 'function' ? Format.number(n) : String(n); } catch (err) { return String(n); }
  };

  /** Back to prev after a change that cannot be shown or saved: what you see is what is stored. */
  function rollback(prev) {
    state = prev;
    version += 1;
    derivedCache = null;
  }

  let pendingRestore = null;  // the v3 copy load() took the training data from, until that is saved
  let copiesDropped = false;  // a full storage cost the copy of the previous version's data (shown once)
  function saveState(next) {
    const saved = Store.save(storage, next, { release: pendingRestore });
    if (!saved.ok) return saved;
    lastSaveAt = Date.now();
    if (pendingRestore) { Store.settleRestore(storage, pendingRestore); pendingRestore = null; }
    if (saved.dropped && !copiesDropped) {
      copiesDropped = true;
      if (ready) toast(t('store.notice.copiesDropped'), { kind: 'info', duration: 12000 });
    }
    return saved;
  }

  function commit(next, o, prev, undoToken) {
    if (next === prev) next = clone(prev);
    deepFreeze(next);
    state = next;
    version += 1;
    derivedCache = null;
    // Never store a state the app cannot show: it would fail again on every launch.
    try { derived(); } catch (err) {
      console.error('VeyvoUI.app.update: the new state cannot be shown', err);
      rollback(prev);
      toast(t('ui.errors.unknown'), { kind: 'error' });
      return { ok: false, error: 'derive-failed' };
    }
    const saved = saveState(next);
    if (!saved.ok) {
      // Nothing was written: keep the stored state, show only the error (no success or Undo toast),
      // and let the caller keep its form open so a retry cannot add the change twice.
      rollback(prev);
      toast(t('store.error.' + saved.error), { kind: 'error', duration: 12000 });
      return { ok: false, error: saved.error };
    }
    maybeBackup();
    if (o.render === 'shell') renderShell();
    else if (o.render !== false) renderAll({ animate: false, reason: o.reason || 'update' });
    emit('state', { reason: o.reason || 'update', prev, next });
    if (o.toast || o.undo) {
      let action = null;
      if (o.undo) {
        action = {
          label: t('ui.toast.undo'),
          run: () => {
            if (undoToken) update(s => Store.applyUndo(s, undoToken), { reason: 'undo', toast: t('ui.toast.undone') });
            else update(() => clone(prev), { reason: 'undo', toast: t('ui.toast.undone') });
          }
        };
      }
      toast(o.toast || t('common.status.saved'), { action, kind: o.toastKind || 'success' });
    }
    return { ok: true };
  }

  // ================================================================ backups (once per day where supported)
  let backupWarned = false;
  let backupLast = null;      // { ok, path | error, at } of the latest daily snapshot (Settings shows a failure)
  let loadNotice = null;      // the start-up notice while it waits to be shown (a backup failure joins it)
  function maybeBackup() {
    const B = Platform.backup;
    if (!B || !B.supported || !state || !todayKey) return;
    if (!state.runHistory.length && !state.recoveryLogs.length) return;
    const key = 'veyvo-last-backup';
    if (readLS(key) === todayKey) return;
    writeLS(key, todayKey);
    const snapshot = state;
    Platform.version().catch(() => null)
      .then(v => B.snapshot(Store.exportBackup(snapshot, readLS(Store.NUTRITION_KEY), { appVersion: v, exportedAt: new Date(), legacy: readLS(Store.LEGACY_BACKUP_KEY) })))
      .then(r => {
        backupLast = { ok: true, path: (r && r.path) || null, at: new Date().toISOString() };
        emit('backup', { ok: true, path: r && r.path });
      }, err => {
        writeLS(key, '');
        backupLast = { ok: false, error: err, at: new Date().toISOString() };
        emit('backup', { ok: false, error: err });
        if (backupWarned) return;
        backupWarned = true;
        const message = t('ui.backup.failed', { message: errorText(err) });
        // On the upgrade launch the migration notice follows within 600 ms and would replace this toast.
        if (loadNotice) { loadNotice.messages.push(message); loadNotice.kind = 'error'; }
        else toast(message, { kind: 'error' });
      });
  }

  // ================================================================ pages + navigation
  function sectionFor(name, create) {
    let section = els.main && els.main.querySelector('[data-page="' + name + '"]');
    if (!section && create && els.main) {
      section = h('section.page', { dataset: { page: name }, 'aria-labelledby': 'page-title', hidden: true });
      els.main.append(section);
    }
    return section;
  }
  const pagesApi = {
    /** register(name, { title: i18nKey, render(container, ctx), actions?(ctx) -> Node, eyebrow?(ctx) -> string, onLeave?() }) */
    register(name, def) {
      if (!name || !def || typeof def.render !== 'function') throw new Error('VeyvoUI.app.pages.register: need a name and render()');
      pages.set(name, def);
      if (els.main) sectionFor(name, true);
      if (ready && name === currentPage) renderAll({ animate: false, reason: 'register' });
    },
    get: name => pages.get(name) || null,
    list: () => Array.from(pages.keys()),
    current: () => currentPage
  };

  function ctx(opts) {
    return {
      app: api, state, derived: derived(), today: todayKey, locale: I18n.getLocale(),
      t, fmt, dom, h, icons, motion, charts, components: componentsApi, platform: Platform,
      animate: !!opts.animate, reason: opts.reason || 'render', params: pageParams, isPhone: mqPhone.matches
    };
  }

  function pageFromHash() {
    const name = String(root.location && root.location.hash || '').replace(/^#\/?/, '').split(/[?/]/)[0];
    return pages.has(name) ? name : null;
  }

  /** navigate(name, { params, animate = true, focus = true, replace }) */
  function navigate(name, options) {
    const o = options || {};
    let target = name;
    if (!pages.has(target)) { console.warn('VeyvoUI.app.navigate: unknown page', name); target = 'home'; }
    const prev = currentPage;
    if (prev && prev !== target) {
      const pd = pages.get(prev);
      if (pd && typeof pd.onLeave === 'function') { try { pd.onLeave(); } catch (err) { console.error(err); } }
    }
    currentPage = target;
    pageParams = o.params || null;
    sectionFor(target, true);
    $$('[data-page]', els.main).forEach(sec => { sec.hidden = sec.getAttribute('data-page') !== target; });
    if (!o.fromHash) { try { root.history.replaceState(null, '', '#' + target); } catch (e) { /* file:// without history */ } }
    if (els.main) els.main.scrollTop = 0;
    renderShell();
    renderPage({ animate: o.animate !== false, reason: 'navigate' });
    if (prev !== target) motion.pageEnter(sectionFor(target));
    if (o.focus !== false && ready && els.title) els.title.focus({ preventScroll: true });
    emit('navigate', { from: prev, to: target, params: pageParams });
  }

  function activeKey(section) {
    const a = doc.activeElement;
    if (!a || !section.contains(a)) return null;
    if (a.getAttribute('data-key')) return a.getAttribute('data-key');
    return a.id ? '#' + a.id : null;
  }
  function restoreFocus(section, key) {
    if (!key) return;
    let el = null;
    try { el = key[0] === '#' ? section.querySelector('#' + CSS.escape(key.slice(1))) : section.querySelector('[data-key="' + CSS.escape(key) + '"]'); } catch (e) { el = null; }
    if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
  }

  function renderPage(opts) {
    const o = opts || {};
    const def = pages.get(currentPage);
    const section = sectionFor(currentPage, true);
    if (!def || !section) return;
    const animate = !!o.animate && !motion.prefersReduced();
    section.dataset.anim = animate ? 'on' : 'off';
    const scroller = els.main;
    const keepScroll = !animate && scroller ? scroller.scrollTop : 0;
    const focusKey = !animate ? activeKey(section) : null;
    try {
      def.render(section, ctx({ animate, reason: o.reason }));
    } catch (err) {
      console.error('VeyvoUI page "' + currentPage + '" failed', err);
      dom.mount(section, componentsApi.create('empty', {
        icon: 'warning', title: t('ui.errors.pageFailed'), text: String(err && err.message || err),
        actions: [h('button.btn.btn-secondary', { type: 'button', onClick: () => renderPage({ animate: false }) }, t('common.button.retry'))]
      }));
    }
    icons.hydrate(section);
    I18n.apply(section);
    if (!animate && scroller) { scroller.scrollTop = keepScroll; restoreFocus(section, focusKey); }
  }

  function renderAll(opts) { renderShell(); renderPage(opts || { animate: false }); }

  // ================================================================ shell
  function cacheShell() {
    els.app = $('#app');
    els.main = $('#main');
    els.nav = $('#nav');
    els.lane = $('.nav-lane', els.nav || doc);
    els.title = $('#page-title');
    els.date = $('[data-slot="date"]');
    els.badge = $('[data-slot="next-badge"]');
    els.conn = $('[data-slot="connection"]');
    els.profile = $('[data-slot="profile"]');
    els.mProfile = $('[data-slot="m-profile"]');
    els.actions = $('[data-slot="topbar-actions"]');
    els.dialogRoot = $('#dialog-root') || doc.body;
    els.toastRoot = $('#toast-root');
    pages.forEach((def, name) => sectionFor(name, true));
  }

  function positionLane() {
    if (!els.nav || !els.lane) return;
    const active = els.nav.querySelector('.nav-item[aria-current="page"]');
    if (!active) { els.lane.style.setProperty('--lane-o', '0'); return; }
    const y = active.offsetTop + (active.offsetHeight - 20) / 2;
    els.lane.style.setProperty('--lane-y', y + 'px');
    els.lane.style.setProperty('--lane-o', '1');
  }

  function stravaWhen(iso) {
    if (!iso) return null;
    const local = new Date(iso);
    if (!Number.isFinite(local.getTime())) return null;
    const key = Format.toDateKey(local);
    if (key === todayKey) return t('ui.strava.todayAt', { time: String(local.getHours()).padStart(2, '0') + ':' + String(local.getMinutes()).padStart(2, '0') });
    return fmt.date(key, 'short');
  }

  function renderConnection() {
    const slot = els.conn;
    if (!slot || !state) return;
    if (!Platform.strava || !Platform.strava.supported) { slot.hidden = true; return; }
    slot.hidden = false;
    const s = state.strava;
    let cls, icon, title, sub = null;
    if (stravaBusy) { cls = 'is-busy'; icon = 'refresh'; title = t('ui.strava.syncing'); }
    else if (!s.connected) { cls = 'is-off'; icon = 'link'; title = t('ui.strava.connect'); }
    else if (s.lastError) { cls = 'is-error'; icon = 'warning'; title = t('ui.strava.errorShort'); sub = s.lastError; }
    else { cls = 'is-ok'; icon = 'link'; title = t('ui.strava.name'); sub = s.lastSync ? stravaWhen(s.lastSync) : t('ui.strava.never'); }
    const full = s.lastError || (s.connected && s.lastSync ? t('ui.strava.syncedAt', { when: stravaWhen(s.lastSync) }) : null);
    slot.replaceChildren(h('button.conn', { type: 'button', class: cls, dataset: { action: 'connection' }, title: full, 'aria-label': full ? title + ', ' + full : title },
      icons.get(icon), h('span.conn-text', h('span', title), sub ? h('small.truncate', sub) : null), h('span.conn-dot', { 'aria-hidden': 'true' })));
  }

  function avatarNode(profile) {
    const initial = (profile.name || '').trim().charAt(0).toLocaleUpperCase(I18n.getLocale());
    return h('span.avatar', { 'aria-hidden': 'true' }, initial || icons.get('user', { size: 16 }));
  }

  function renderProfile() {
    if (!state) return;
    const p = state.profile;
    const name = p.name || t('ui.profile.anonymous');
    const dark = state.theme !== 'light';
    if (els.profile) {
      els.profile.replaceChildren(
        h('button.me-main', { type: 'button', dataset: { action: 'profile' }, title: t('ui.profile.edit') },
          avatarNode(p),
          h('span.me-text', h('span.me-name.truncate', name), h('span.me-goal.truncate', fmt.goal(p)))),
        h('button.icon-btn.icon-btn-sm', { type: 'button', dataset: { action: 'toggle-theme' }, 'aria-label': t(dark ? 'ui.theme.toLight' : 'ui.theme.toDark'), title: t(dark ? 'ui.theme.toLight' : 'ui.theme.toDark') },
          icons.get(dark ? 'sun' : 'moon', { size: 16 })));
    }
    if (els.mProfile) {
      els.mProfile.replaceChildren(avatarNode(p));
      els.mProfile.setAttribute('aria-label', t('ui.nav.more'));
    }
  }

  function renderShell() {
    if (!state) return;
    I18n.apply(doc.body);
    const d = derived();
    $$('[data-nav]').forEach(a => { if (a.getAttribute('data-nav') === currentPage) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    // Phone tab bar: a page without its own tab (Před během) lives under "Více", so that tab lights up.
    const moreTab = $('#tabbar [data-action="more"]');
    if (moreTab) moreTab.classList.toggle('is-current', !!currentPage && !$('#tabbar [data-nav="' + currentPage + '"]'));
    if (mqRail.matches) $$('.sidebar .nav-item').forEach(a => { const label = a.querySelector('.side-label'); if (label) a.title = label.textContent; });
    else $$('.sidebar .nav-item[title]').forEach(a => a.removeAttribute('title'));
    positionLane();
    if (els.badge) {
      const next = d.nextSession;
      if (next && next.date) {
        const isToday = next.date === d.today;
        els.badge.hidden = false;
        els.badge.classList.toggle('is-today', isToday);
        els.badge.replaceChildren(h('span.sr-only', t('ui.nav.nextRun') + ' '), isToday ? I18n.t('common.today') : fmt.date(next.date, 'short'));
      } else { els.badge.hidden = true; els.badge.replaceChildren(); }
    }
    const def = pages.get(currentPage);
    const title = def ? t(def.title) : '';
    if (els.title) els.title.textContent = title;
    doc.title = title ? title + ' · VEYVO' : 'VEYVO';
    const c = ctx({ animate: false, reason: 'shell' });
    if (els.date) els.date.textContent = def && typeof def.eyebrow === 'function' ? def.eyebrow(c) : fmt.date(todayKey, 'long');
    if (els.actions) {
      let node = null;
      try { node = def && typeof def.actions === 'function' ? def.actions(c) : null; } catch (err) { console.error(err); }
      els.actions.replaceChildren();
      if (node) els.actions.append(node);
    }
    renderConnection();
    renderProfile();
  }

  // ================================================================ dialogs
  /**
   * create({ title, eyebrow, body, actions, size: 'sm'|'md'|'lg', kind: 'modal'|'sheet', className,
   *          dismissible = true, initialFocus, onClose(result), beforeClose(result) -> false to keep open,
   *          isBusy() -> true while it holds unsaved input (an Android update then waits) })
   * -> handle { el, panel, head, body, foot, titleEl, close(result), setTitle(text), setBusy(bool), isOpen(), isBusy() }
   * Native <dialog>.showModal(): page inert, Esc closes, focus returns to the opener. Desktop: centred
   * modal or right side sheet. Phone (<= 760 px): bottom sheet (sheets are full height).
   */
  function createDialog(options) {
    const o = Object.assign({ size: 'md', kind: 'modal', dismissible: true }, options || {});
    const titleId = dom.uid('dlg-t');
    const titleEl = h('h2.dlg-title', { id: titleId }, o.title || '');
    const closeBtn = o.dismissible ? h('button.icon-btn.dlg-close', { type: 'button', 'aria-label': t('ui.dialog.close'), title: t('ui.dialog.close') }, icons.get('x')) : null;
    const head = h('div.dlg-head', h('div.dlg-titles', o.eyebrow ? h('span.eyebrow', o.eyebrow) : null, titleEl), closeBtn);
    const body = h('div.dlg-body');
    const bodyContent = typeof o.body === 'string' ? h('p', o.body) : o.body;
    if (bodyContent) dom.mount(body, bodyContent);
    const foot = h('div.dlg-foot');
    (o.actions || []).forEach(a => foot.append(a && a.nodeType ? a : h('button', { type: 'button', class: ['btn', 'btn-' + (a.kind || 'secondary')], onClick: () => a.run && a.run(handle) }, a.label)));
    const panel = h('div.dlg-panel', { tabindex: '-1' }, h('div.dlg-grab', { 'aria-hidden': 'true' }), head, body, foot);
    const el = h('dialog', { class: ['dlg', 'dlg-' + o.kind, 'dlg-' + o.size, o.className], 'aria-labelledby': titleId }, panel);
    const opener = doc.activeElement;
    let closed = false, downOnBackdrop = false;
    const handle = {
      el, panel, head, body, foot, titleEl,
      isOpen: () => !closed,
      isBusy() {
        if (closed || typeof o.isBusy !== 'function') return false;
        try { return !!o.isBusy(); } catch (err) { return false; }
      },
      setTitle(text) { titleEl.textContent = text; },
      setBusy(busy) { panel.setAttribute('aria-busy', busy ? 'true' : 'false'); $$('button', foot).forEach(b => { b.disabled = !!busy; }); },
      close(result) {
        if (closed) return;
        if (typeof o.beforeClose === 'function' && o.beforeClose(result) === false) return;
        closed = true;
        const i = dialogStack.indexOf(handle);
        if (i >= 0) dialogStack.splice(i, 1);
        const finish = () => {
          if (els.toastRoot && el.contains(els.toastRoot)) placeToasts();
          try { el.close(); } catch (e) { /* already closed */ }
          el.remove();
          if (opener && typeof opener.focus === 'function' && doc.contains(opener)) opener.focus({ preventScroll: true });
          if (typeof o.onClose === 'function') { try { o.onClose(result); } catch (err) { console.error(err); } }
          emit('dialog', { open: false, count: dialogStack.length });
        };
        if (motion.prefersReduced()) finish();
        else { el.classList.add('is-closing'); setTimeout(finish, 190); }
      }
    };
    if (closeBtn) closeBtn.addEventListener('click', () => handle.close());
    el.addEventListener('cancel', e => { e.preventDefault(); if (o.dismissible) handle.close(); });
    el.addEventListener('pointerdown', e => { downOnBackdrop = e.target === el; });
    el.addEventListener('click', e => { if (e.target === el && downOnBackdrop && o.dismissible) handle.close(); downOnBackdrop = false; });
    els.dialogRoot.append(el);
    icons.hydrate(el);
    el.showModal();
    dialogStack.push(handle);
    // Initial focus: the given element, else the first form field, else the panel itself (no ring).
    const initial = typeof o.initialFocus === 'string' ? $(o.initialFocus, el) : o.initialFocus;
    const field = dom.focusables(body).find(n => n.matches('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea'));
    (initial || field || panel).focus({ preventScroll: true });
    placeToasts();
    emit('dialog', { open: true, count: dialogStack.length });
    return handle;
  }

  /** True while an open dialog holds unsaved input (a run being typed, an unsaved profile). */
  function anyDialogBusy() { return dialogStack.some(d => d.isBusy()); }

  const dialogsApi = {
    /** register(name, { open(params, app) -> handle | Promise }) */
    register(name, def) {
      if (!name || !def || typeof def.open !== 'function') throw new Error('VeyvoUI.app.dialogs.register: need a name and open()');
      dialogDefs.set(name, def);
    },
    has: name => dialogDefs.has(name),
    open(name, params) {
      const def = dialogDefs.get(name);
      if (!def) { toast(t('ui.errors.dialogMissing'), { kind: 'error' }); return null; }
      try { return def.open(params || {}, api); } catch (err) {
        console.error('VeyvoUI dialog "' + name + '" failed', err);
        toast(t('ui.errors.unknown'), { kind: 'error' });
        return null;
      }
    },
    create: createDialog,
    close(result) { const top = dialogStack[dialogStack.length - 1]; if (top) top.close(result); },
    closeAll() { dialogStack.slice().reverse().forEach(d => d.close()); },
    isOpen: () => dialogStack.length > 0,
    /** true while an open dialog holds unsaved input (createDialog's isBusy) */
    isBusy: anyDialogBusy,
    top: () => dialogStack[dialogStack.length - 1] || null
  };

  /** confirm({ title, body, confirmLabel, cancelLabel, danger }) -> Promise<boolean> (styled dialog). */
  function confirm(options) {
    const o = options || {};
    return new Promise(resolve => {
      let result = false;
      const cancel = h('button.btn.btn-secondary', { type: 'button' }, o.cancelLabel || t('common.button.cancel'));
      const ok = h('button', { type: 'button', class: ['btn', o.danger ? 'btn-danger-solid' : 'btn-primary'] }, o.confirmLabel || t('common.button.confirm'));
      const d = createDialog({
        title: o.title || t('ui.confirm.title'), size: 'sm', kind: 'modal', className: 'dlg-confirm',
        body: o.body ? (typeof o.body === 'string' ? h('p', fmt.typo(o.body)) : o.body) : null,
        actions: [cancel, ok], initialFocus: o.danger ? cancel : ok,
        onClose: () => resolve(result)
      });
      cancel.addEventListener('click', () => d.close(false));
      ok.addEventListener('click', () => { result = true; d.close(true); });
    });
  }

  // ================================================================ toast
  let currentToast = null;
  /** The toast region lives in the top-most open dialog (top layer, not inert) or in <body>. */
  function placeToasts() {
    const region = els.toastRoot;
    if (!region) return;
    const top = dialogStack[dialogStack.length - 1];
    const host = top ? top.el : doc.body;
    if (region.parentNode !== host) host.appendChild(region);
  }
  /** toast(message, { action: { label, run }, kind: 'info'|'success'|'error', duration, icon }) -> { dismiss() } */
  function toast(message, options) {
    const o = options || {};
    const region = els.toastRoot || $('#toast-root');
    if (!region) { console.log('[toast]', message); return { dismiss() {} }; }
    if (currentToast) currentToast.dismiss(true);
    placeToasts();
    const kind = o.kind || 'info';
    const duration = o.duration || (o.action ? 6500 : kind === 'error' ? 7000 : 3200);
    const iconName = o.icon || (kind === 'error' ? 'warning' : kind === 'success' ? 'check-circle' : 'info');
    let timer = null, remaining = duration, startedAt = 0, gone = false;
    const el = h('div', { class: ['toast', 'is-' + kind], role: kind === 'error' ? 'alert' : null, style: { '--toast-ms': duration + 'ms' } },
      icons.get(iconName), h('div.toast-msg', fmt.typo(message)));
    const handle = {
      el, hasAction: !!(o.action && o.action.label),
      dismiss(immediate) {
        if (gone) return;
        gone = true;
        clearTimeout(timer);
        if (currentToast === handle) currentToast = null;
        if (immediate || motion.prefersReduced()) el.remove();
        else { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 180); }
      }
    };
    if (o.action && o.action.label) {
      el.append(h('button.toast-action', { type: 'button', onClick: () => { handle.dismiss(); try { o.action.run(); } catch (err) { console.error(err); } } }, o.action.label));
    }
    el.append(h('button.toast-close', { type: 'button', 'aria-label': t('ui.toast.close'), onClick: () => handle.dismiss() }, icons.get('x', { size: 15 })));
    if (!motion.prefersReduced()) el.append(h('span.toast-timer', { 'aria-hidden': 'true' }));
    const run = () => { startedAt = Date.now(); timer = setTimeout(() => handle.dismiss(), remaining); };
    const pause = () => { clearTimeout(timer); remaining = Math.max(1200, remaining - (Date.now() - startedAt)); };
    el.addEventListener('mouseenter', pause);
    el.addEventListener('mouseleave', run);
    el.addEventListener('focusin', pause);
    el.addEventListener('focusout', run);
    region.append(el);
    currentToast = handle;
    run();
    return handle;
  }

  /** undoIdle(ms) -> Promise<boolean>: true once no toast offers an action (Undo) any more, false after ms. */
  function undoIdle(ms) {
    const end = Date.now() + ms;
    return new Promise(resolve => {
      const look = () => {
        if (!currentToast || !currentToast.hasAction) resolve(true);
        else if (Date.now() >= end) resolve(false);
        else setTimeout(look, 150);
      };
      look();
    });
  }

  // ================================================================ theme + language
  function applyTheme(theme) {
    const html = doc.documentElement;
    html.dataset.theme = theme;
    const cs = root.getComputedStyle(html);
    const bg = cs.getPropertyValue('--titlebar-bg').trim() || (theme === 'light' ? '#F2F3F5' : '#0D0E11');
    const fg = cs.getPropertyValue('--titlebar-fg').trim() || (theme === 'light' ? '#0E1013' : '#F3F4F6');
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
    try { Platform.setTitleBarTheme({ color: bg, symbolColor: fg }); } catch (err) { /* window chrome is cosmetic */ }
  }
  /** setTheme('dark' | 'light'): [data-theme], native title bar colours, saved in state.theme. */
  function setTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    const apply = () => {
      applyTheme(next);
      if (state && state.theme !== next) update(s => { s.theme = next; }, { reason: 'theme', render: 'shell' });
      else renderShell();
      emit('theme', next);
    };
    if (ready && typeof doc.startViewTransition === 'function' && !motion.prefersReduced()) doc.startViewTransition(apply);
    else apply();
  }
  /** setLanguage('cs' | 'en'): VeyvoI18n locale, <html lang>, state.language, full re-render. */
  function setLanguage(locale) {
    const next = Format.normalizeLocale(locale, 'cs');
    I18n.setLocale(next);
    doc.documentElement.lang = next;
    derivedCache = null;
    if (state && state.language !== next) update(s => { s.language = next; }, { reason: 'language' });
    else renderAll({ animate: false, reason: 'language' });
    emit('language', next);
  }

  // ================================================================ Strava (desktop)
  let stravaBusy = false, stravaAthlete = null, stravaTimer = null;
  const STRAVA_EVERY_MS = 5 * 60 * 1000;

  /** Electron main's activity -> Run (date + start time sliced from start_date_local, never new Date()). */
  function stravaToRun(a) {
    if (!a || a.id === undefined || a.id === null) return null;
    const local = String(a.startDateLocal || a.startDate || '');
    const clock = local.slice(11, 16);
    const run = {
      id: 'strava-' + a.id, stravaActivityId: String(a.id), source: 'strava',
      date: local.slice(0, 10), startTime: /^\d{2}:\d{2}$/.test(clock) ? clock : null, type: 'run',
      name: typeof a.name === 'string' ? a.name : '', distance: a.distanceKm, movingSeconds: a.movingTime,
      effort: null, note: '',
      averageHeartrate: Number.isFinite(a.averageHeartrate) && a.averageHeartrate > 0 ? a.averageHeartrate : null,
      elevationGain: Number.isFinite(a.totalElevationGain) ? a.totalElevationGain : null
    };
    // Strava's max_heartrate (0.6): HRmax for the plan comes from peaks (docs/plan-engine.md §3.5).
    if (Number.isFinite(a.maxHeartrate) && a.maxHeartrate > 0 && a.maxHeartrate <= 300) run.maxHeartrate = a.maxHeartrate;
    return run;
  }
  function stravaStatus() {
    const s = state ? state.strava : { connected: false, lastSync: null, lastError: null };
    return { supported: !!(Platform.strava && Platform.strava.supported), connected: !!s.connected, busy: stravaBusy, lastSync: s.lastSync, lastError: s.lastError, athlete: stravaAthlete };
  }
  function setStravaError(message, show) {
    const previous = state.strava.lastError;
    update(s => { s.strava = Object.assign({}, s.strava, { lastError: String(message).slice(0, 500) }); }, { reason: 'strava-error', render: 'shell' });
    if (show || previous !== String(message).slice(0, 500)) toast(t('ui.strava.failed', { message }), { kind: 'error', action: { label: t('common.button.retry'), run: () => stravaSync({ manual: true }) } });
  }
  /**
   * sync({ manual }) -> Promise<{ ok, added?, updated?, error? }>. Imports through
   * VeyvoStore.importStravaRuns (duplicate rules, typed time wins, deleted runs stay deleted), stores
   * lastSync / lastError and surfaces failures (sidebar status + toast). Never throws.
   */
  async function stravaSync(options) {
    const o = options || {};
    if (!Platform.strava || !Platform.strava.supported) return { ok: false, unsupported: true };
    if (stravaBusy) return { ok: false, busy: true };
    if (!state.strava.connected && !o.manual) return { ok: false, disconnected: true };
    stravaBusy = true;
    renderConnection();
    emit('strava', stravaStatus());
    try {
      const list = await Platform.strava.sync();
      const incoming = (Array.isArray(list) ? list : []).map(stravaToRun).filter(Boolean);
      let summary = null;
      const changed = (() => {
        const probe = Store.importStravaRuns(state, incoming);
        return probe.added > 0 || probe.updated > 0;
      })();
      const r = update(s => {
        const r = Store.importStravaRuns(s, incoming);
        summary = r;
        const next = r.state;
        next.strava = Object.assign({}, next.strava, { connected: true, lastSync: new Date().toISOString(), lastError: null });
        return next;
      }, { reason: 'strava-sync', render: changed ? true : 'shell', rebaseToast: 'caller' });
      const plan = r && r.rebased && r.rebased.message ? r.rebased : null;
      const text = summary.added > 0 ? t('ui.strava.imported', { n: summary.added }) : o.manual ? t('ui.strava.upToDate') : '';
      if (plan) toast((text ? text + ' ' : '') + plan.message, { kind: 'info', duration: 10000, action: plan.action });
      else if (text) toast(text, { kind: 'success' });
      return { ok: true, added: summary.added, updated: summary.updated, ignored: summary.ignored };
    } catch (err) {
      stravaBusy = false;
      setStravaError(errorText(err), !!o.manual);
      return { ok: false, error: err };
    } finally {
      stravaBusy = false;
      renderConnection();
      emit('strava', stravaStatus());
    }
  }
  async function stravaRefresh() {
    if (!Platform.strava || !Platform.strava.supported) return stravaStatus();
    const st = await Platform.strava.status();
    stravaAthlete = st && st.athlete ? st.athlete : null;
    if (!!(st && st.connected) !== state.strava.connected) update(s => { s.strava = Object.assign({}, s.strava, { connected: !!(st && st.connected) }); }, { reason: 'strava-status', render: 'shell' });
    emit('strava', stravaStatus());
    return stravaStatus();
  }
  /** connect(clientSecret): opens the Strava sign-in in the browser; resolves when the browser opened (throws on error). */
  async function stravaConnect(secret) {
    await Platform.strava.connect(secret);
    toast(t('ui.strava.finishInBrowser'));
  }
  async function stravaDisconnect() {
    await Platform.strava.disconnect();
    stravaAthlete = null;
    update(s => { s.strava = Object.assign({}, s.strava, { connected: false, lastError: null }); }, { reason: 'strava-disconnect', render: 'shell', toast: t('ui.strava.disconnected') });
    emit('strava', stravaStatus());
  }
  function initStrava() {
    if (!Platform.strava || !Platform.strava.supported) return;
    Platform.strava.onEvent(ev => {
      if (!ev) return;
      if (ev.type === 'connected') {
        stravaAthlete = ev.status && ev.status.athlete ? ev.status.athlete : stravaAthlete;
        update(s => { s.strava = Object.assign({}, s.strava, { connected: true, lastError: null }); }, { reason: 'strava-connected', render: 'shell' });
        toast(t('ui.strava.connectedToast'));
        stravaSync({ manual: false });
      } else if (ev.type === 'error') {
        const message = ev.message || t('ui.errors.unknown');
        update(s => { s.strava = Object.assign({}, s.strava, { lastError: String(message).slice(0, 500) }); }, { reason: 'strava-error', render: 'shell' });
        toast(t('ui.strava.connectFailed', { message }), { kind: 'error' });
      }
      emit('strava', stravaStatus());
    });
    stravaRefresh().then(st => { if (st.connected) stravaSync(); }).catch(err => setStravaError(errorText(err), false));
    stravaTimer = setInterval(() => { if (state.strava.connected) stravaSync(); }, STRAVA_EVERY_MS);
  }

  // ================================================================ build channel
  // 'github' (Windows app, GitHub APK) or a store build ('play'): store builds have no updater, no
  // Strava and no wording about the Windows app or APK downloads (src/build-info.js).
  const DEFAULT_BUILD = Object.freeze({ channel: 'github', store: false });
  function buildInfo() {
    const b = Platform && Platform.build;
    return b && typeof b.channel === 'string' && typeof b.store === 'boolean' ? b : DEFAULT_BUILD;
  }

  // ================================================================ updates
  // Windows: electron/main.js runs the schedule and electron-updater; this side shows its statuses.
  // Android (GitHub build): this side schedules the checks (at launch, on return to the app and every
  // 30 min in the foreground, each one only when veyvo-update-next is due: every 4 h, sooner after a
  // failure); the app's native updater downloads, verifies and installs.
  let updateStatus = null;
  let updateAuto = true, updateMode = null, updateInstall = null, updateSilentCapable = false;
  let beforeChecking = null;      // what a 'checking' replaced: a quiet failed check brings it back
  let updateCheck = null;         // the running Android check (a Promise) or null
  let installFlowRunning = false;
  let installWatchUntil = 0;      // install-stage failures toast while installFlow runs and shortly after it
  let updateTimer = null;
  const UPDATE_STATUS_KEY = 'veyvo-update-status';       // Android: { type, version, pageUrl, checkedAt, installed } of the last answer
  const UPDATE_NEXT_KEY = 'veyvo-update-next';           // Android: epoch ms of the next automatic check
  const UPDATE_FAILURES_KEY = 'veyvo-update-failures';   // Android: failed checks in a row
  const UPDATE_TOASTED_KEY = 'veyvo-update-toasted';     // { '<type>|<version>': 'YYYY-MM-DD' }: one toast a day each
  const LAST_VERSION_KEY = 'veyvo-last-version';         // the version that ran last ("Aktualizováno na verzi …")
  const LEGACY_UPDATE_CHECK_KEY = 'veyvo-update-check';  // 0.4: the day of the last daily check (removed)
  const UPDATE_RESULTS = ['current', 'available', 'newer'];
  const UPDATE_KEEP = ['current', 'newer', 'available', 'progress', 'ready', 'installing'];
  const INSTALL_MODES = ['restart', 'silent', 'needs-permission', 'confirm'];
  const UPDATE_FOREGROUND_MS = 30 * 60 * 1000;
  const INSTALL_WATCH_MS = 3 * 60 * 1000;
  const TOASTED_MAX = 10;

  function readUpdateRecord() {
    try { const rec = JSON.parse(readLS(UPDATE_STATUS_KEY) || 'null'); return rec && typeof rec === 'object' && UPDATE_RESULTS.indexOf(rec.type) >= 0 ? rec : null; } catch (e) { return null; }
  }

  /** Android: starts an automatic check when veyvo-update-next is due (and none is running). */
  function maybeCheckUpdates() {
    const U = Platform.updates;
    if (Platform.kind !== 'android' || !U || !U.supported || updateCheck) return;
    const raw = readLS(UPDATE_NEXT_KEY);
    const next = raw === null || raw === '' ? NaN : Number(raw);
    if (!Platform.util.updateDue({ next, now: Date.now() })) return;
    runUpdateCheck(false);
  }

  /** check result -> the schedule's input ('ok' | 'newer' | 'rate_limited' | 'error'). */
  function updateCheckResult(info) {
    if (!info || typeof info !== 'object') return 'error';
    if (info.error) return info.error.code === 'rate_limited' ? 'rate_limited' : 'error';
    if (info.newer && !info.available) return 'newer';
    return 'ok';
  }
  function scheduleNextCheck(info) {
    const result = updateCheckResult(info);
    let failures = Number(readLS(UPDATE_FAILURES_KEY)) || 0;
    if (result === 'error') failures = Math.min(failures + 1, 99);
    else if (result !== 'rate_limited') failures = 0;
    writeLS(UPDATE_FAILURES_KEY, String(failures));
    writeLS(UPDATE_NEXT_KEY, String(Date.now() + Platform.util.nextUpdateDelay({ result, failures, random: Math.random() })));
  }
  /** Android: one check at a time (a manual one joins and upgrades a running automatic one); never rejects. */
  function runUpdateCheck(manual) {
    const U = Platform.updates;
    if (!U || !U.supported) return Promise.resolve(null);
    if (updateCheck) {
      if (manual) Promise.resolve().then(() => U.check({ manual: true })).catch(() => null);
      return updateCheck;
    }
    const running = Promise.resolve().then(() => U.check({ manual: !!manual }))
      .catch(err => ({ available: false, newer: false, error: { code: (err && err.code) || 'failed', message: String((err && err.message) || '') } }))
      .then(info => { scheduleNextCheck(info); return info; })
      .then(info => { updateCheck = null; return info; }, err => { updateCheck = null; console.error('VeyvoUI.app update check', err); return null; });
    updateCheck = running;
    return running;
  }

  function applyUpdateState(s) {
    if (!s || typeof s !== 'object') return;
    if (typeof s.auto === 'boolean') updateAuto = s.auto;
    if (typeof s.mode === 'string') updateMode = s.mode;
    if (s.install === null || INSTALL_MODES.indexOf(s.install) >= 0) updateInstall = s.install;
    updateSilentCapable = s.silentCapable === true;
  }
  function setLocalUpdateStatus(st) {
    updateStatus = st || null;
    emit('updates', updateStatus);
  }

  /** true once per '<type>|<version>' and day (veyvo-update-toasted keeps the newest TOASTED_MAX). */
  function toastOnce(type, version) {
    const key = type + '|' + (version || '');
    let seen = null;
    try { seen = JSON.parse(readLS(UPDATE_TOASTED_KEY) || 'null'); } catch (e) { seen = null; }
    if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
    if (seen[key] === todayKey) return false;
    delete seen[key];
    seen[key] = todayKey;
    const kept = {};
    Object.keys(seen).slice(-TOASTED_MAX).forEach(k => { if (typeof seen[k] === 'string') kept[k] = seen[k]; });
    writeLS(UPDATE_TOASTED_KEY, JSON.stringify(kept));
    return true;
  }
  function installWatchActive() { return installFlowRunning || Date.now() < installWatchUntil; }

  function onUpdateStatus(st) {
    if (!st || typeof st !== 'object' || typeof st.type !== 'string') return;
    const prev = updateStatus;
    // A failed background check keeps the last answer (offline for a moment is not news).
    if (st.type === 'error' && st.stage === 'check' && !st.manual) {
      const kept = prev && UPDATE_KEEP.indexOf(prev.type) >= 0 ? prev
        : (prev && prev.type === 'checking' && beforeChecking && UPDATE_KEEP.indexOf(beforeChecking.type) >= 0 ? beforeChecking : null);
      if (kept) {
        beforeChecking = null;
        if (kept !== prev) setLocalUpdateStatus(kept);
        return;
      }
    }
    if (st.type === 'checking') { if (prev && prev.type !== 'checking') beforeChecking = prev; }
    else beforeChecking = null;
    updateStatus = Object.assign({}, st, st.checkedAt || ['current', 'available', 'newer', 'error', 'ready'].indexOf(st.type) < 0 ? {} : { checkedAt: new Date().toISOString() });
    if (st.type === 'ready' && INSTALL_MODES.indexOf(st.install) >= 0) updateInstall = st.install;
    if (Platform.kind === 'android' && UPDATE_RESULTS.indexOf(updateStatus.type) >= 0) {
      const rec = { type: updateStatus.type, version: updateStatus.version || null, pageUrl: updateStatus.pageUrl || null, checkedAt: updateStatus.checkedAt };
      Platform.version().catch(() => null).then(v => writeLS(UPDATE_STATUS_KEY, JSON.stringify(Object.assign(rec, { installed: v || null }))));
    }
    emit('updates', updateStatus);
    updateToast(st);
  }

  /** The toasts: each type and version once a day; install failures only while installFlow is running. */
  function updateToast(st) {
    const android = Platform.kind === 'android';
    const version = st.version || '';
    const next = () => installFlow().catch(err => toast(errorText(err), { kind: 'error' }));
    if (st.type === 'error' && st.stage === 'install') {
      if (installWatchActive()) { installWatchUntil = 0; toast(errorText(st), { kind: 'error', duration: 9000 }); }
      return;
    }
    if (st.type === 'ready') {
      if (android && st.error && installWatchActive()) { installWatchUntil = 0; toast(errorText(st.error), { kind: 'error', duration: 9000 }); return; }
      if (st.error || st.declined) installWatchUntil = 0;
      if (!toastOnce('ready', version)) return;
      if (!android) {
        toast(t('ui.updates.ready', { version }), { duration: 15000, icon: 'download', action: { label: t('ui.updates.restart'), run: next } });
        return;
      }
      const silent = st.install === 'silent' && updateAuto && !st.declined && !st.error;
      toast(t(silent ? 'ui.updates.readyAuto' : 'ui.updates.readyTap', { version }), { duration: 15000, icon: 'download', action: { label: t('ui.updates.install'), run: next } });
    } else if (st.type === 'available' && (st.manual || (android && updateMode === 'browser'))) {
      if (!toastOnce('available', version)) return;
      // Android's own updater downloads and then installs (the app closes): say both
      const label = android && updateMode === 'native' ? 'ui.updates.downloadInstall' : 'ui.updates.download';
      toast(t('ui.updates.available', { version }), { duration: 12000, icon: 'download', action: { label: t(label), run: next } });
    } else if (st.type === 'newer' && st.portable && st.pageUrl) {
      if (!toastOnce('newer', version)) return;
      const pageUrl = st.pageUrl;
      toast(t('ui.updates.released', { version }), { duration: 12000, icon: 'download', action: { label: t('ui.updates.openRelease'), run: () => Platform.openExternal(pageUrl).catch(err => toast(errorText(err), { kind: 'error' })) } });
    }
  }

  /**
   * installFlow(): the next step of an update, from a toast or Settings. A found version downloads
   * first (Windows: in the background, ready arrives as a status; Android browser mode: the download
   * opens). Android then asks for the one-time install permission when needed (an explainer first),
   * shows "Instaluji…", waits until the last save is on disk and lets the native updater install.
   * Rejects with a coded error for the caller to show; an Android install failure is shown here.
   */
  /** A dialog holds unsaved input: the install (which closes the app) waits for a tap instead. */
  function waitForDialog(ready) {
    toast(t('ui.updates.readyTap', { version: ready.version || '' }), {
      duration: 15000, icon: 'download',
      action: { label: t('ui.updates.install'), run: () => installFlow().catch(err => toast(errorText(err), { kind: 'error' })) }
    });
  }

  async function installFlow() {
    const U = Platform.updates;
    if (installFlowRunning) return;
    installFlowRunning = true;
    try {
      const android = Platform.kind === 'android';
      let stepped = false;
      if (updateStatus && updateStatus.type === 'available') {
        await U.install();
        stepped = true;
        if (!android) return;
      }
      if (!android) { await U.install(); return; }
      let s = await U.state();
      applyUpdateState(s);
      const ready = s && s.status && s.status.type === 'ready' ? s.status : null;
      if (!ready) { if (!stepped) await U.install(); return; }
      // the download took a while and the run dialog now holds typed input: do not close the app over it
      if (stepped && anyDialogBusy()) { waitForDialog(ready); return; }
      if (s.install === 'needs-permission') {
        // "Later versions then install on their own" holds only where the background install can run
        const ok = await confirm({
          title: t('ui.updates.permission.title'), body: t(s.silentCapable && s.auto ? 'ui.updates.permission.body' : 'ui.updates.permission.bodyConfirm'),
          confirmLabel: t('ui.updates.permission.open'), cancelLabel: t('ui.updates.permission.later')
        });
        if (!ok) return;
        const granted = await U.allowInstalls();
        if (!granted || !granted.granted) { toast(t('ui.updates.permission.missing'), { duration: 9000 }); return; }
        s = await U.state();
        applyUpdateState(s);
      }
      const previous = updateStatus;
      setLocalUpdateStatus({ type: 'installing', version: ready.version });
      toast(t('ui.updates.installing', { version: ready.version || '' }), { duration: 12000, icon: 'refresh' });
      // localStorage reaches the disk a moment after a save: never let the installer kill the app before that
      const margin = Platform.util.UPDATE_TIMING.flushMarginMs;
      const wait = Math.max(0, lastSaveAt + margin - Date.now());
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if (anyDialogBusy()) {
        if (!updateStatus || updateStatus.type === 'installing') setLocalUpdateStatus(previous);
        waitForDialog(ready);
        return;
      }
      try {
        await U.install();
        installWatchUntil = Date.now() + INSTALL_WATCH_MS;
      } catch (err) {
        // The platform may have said what happened already: error{stage:'install'} when the file failed its
        // re-check and is gone (updateToast showed it), or ready when the file is kept for another try.
        const told = updateStatus && updateStatus.type === 'error' && updateStatus.stage === 'install';
        if (!updateStatus || updateStatus.type === 'installing') setLocalUpdateStatus(previous);
        if (!told) toast(errorText(err), { kind: 'error' });
      }
    } finally {
      installFlowRunning = false;
    }
  }

  /** setAuto(on): the per-device "Automatické aktualizace" switch (rejects when the platform refuses). */
  function setUpdateAuto(enabled) {
    return Promise.resolve().then(() => Platform.updates.setAuto(enabled)).then(r => {
      updateAuto = r && typeof r.auto === 'boolean' ? r.auto : enabled === true;
      emit('updates', updateStatus);
      // switched on while a found version waits for a tap: fetch it now
      if (Platform.kind === 'android' && updateAuto && updateStatus && updateStatus.type === 'available' && updateStatus.manual) runUpdateCheck(false);
      return { auto: updateAuto };
    });
  }

  /** "Aktualizováno na verzi X" once after the app updated itself; the next Android check runs at once. */
  function showUpdatedToast() {
    return Platform.version().catch(() => null).then(current => {
      if (typeof current !== 'string' || !current) return;
      const rec = readUpdateRecord();
      const prev = readLS(LAST_VERSION_KEY) || (rec && typeof rec.installed === 'string' ? rec.installed : null);
      if (prev && Platform.util.isNewerVersion(current, prev)) {
        setTimeout(() => toast(t('ui.updates.updated', { version: current }), { kind: 'success', duration: 5000 }), 1200);
        writeLS(UPDATE_NEXT_KEY, '0');
      }
      writeLS(LAST_VERSION_KEY, current);
    });
  }

  /** Tells the native updater whether a dialog holds unsaved input (a background install then waits). */
  function reportUpdateBusy() {
    const U = Platform.updates;
    if (U && U.supported && typeof U.setBusy === 'function') { try { U.setBusy(anyDialogBusy()); } catch (err) { /* not critical */ } }
  }

  function initUpdates() {
    removeLS(LEGACY_UPDATE_CHECK_KEY);
    const U = Platform.updates;
    if (!U || !U.supported) return;
    const android = Platform.kind === 'android';
    U.onStatus(onUpdateStatus);
    // What the updater already knows (a downloaded version, Windows' last answer) shows without a toast;
    // on Android otherwise the last answer while it still fits this install.
    Promise.resolve().then(() => U.state()).catch(() => null).then(s => {
      applyUpdateState(s);
      if (s && s.status) return Object.assign({}, s.status, { restored: true });
      const rec = android ? readUpdateRecord() : null;
      return rec ? Platform.version().catch(() => null).then(v => Platform.util.restoredUpdateStatus(rec, v)) : null;
    }).then(restored => {
      if (restored) {
        // An Android 'available' from the last session is only looked up again (so its download works after
        // a restart), never shown: it has no `manual`, so it would read "downloading" with the Check button
        // off, and its download link is gone. A failed re-check then leaves the previous status.
        const recheck = android && restored.type === 'available';
        if (!recheck) {
          if (!updateStatus) updateStatus = restored;
          else if (updateStatus.type === 'checking' && !beforeChecking) beforeChecking = restored;
        }
        if (recheck) runUpdateCheck(false);
      }
      emit('updates', updateStatus);
    }).catch(err => console.error('VeyvoUI.app updates', err));
    // the launch check reads veyvo-update-next after showUpdatedToast wrote it: an update just installed
    // checks again at once
    const updated = showUpdatedToast();
    if (android) {
      updated.catch(() => null).then(() => maybeCheckUpdates());
      // foreground only: Capacitor keeps WebView timers running in the background; the return-to-app
      // triggers (visibilitychange, focus, appStateChange) catch a check that came due meanwhile
      updateTimer = setInterval(() => { if (!doc.hidden) maybeCheckUpdates(); }, UPDATE_FOREGROUND_MS);
    }
  }

  // ================================================================ components registry
  const componentsApi = {
    register(name, factory) { if (typeof factory !== 'function') throw new Error('components.register needs a factory'); componentDefs.set(name, factory); },
    has: name => componentDefs.has(name),
    get: name => componentDefs.get(name) || null,
    create(name, props) {
      const factory = componentDefs.get(name);
      if (!factory) throw new Error('VeyvoUI.app.components: unknown component "' + name + '"');
      return factory(props || {}, api);
    },
    list: () => Array.from(componentDefs.keys())
  };

  function radioKeys(group, items, select) {
    group.addEventListener('keydown', e => {
      const map = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      const i = items.indexOf(doc.activeElement);
      if (i < 0) return;
      let next = null;
      if (map[e.key]) next = (i + map[e.key] + items.length) % items.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      if (next === null) return;
      e.preventDefault();
      items[next].focus();
      select(next);
    });
  }

  /** segmented({ options: [{ value, label, count?, icon?, dot? }], value, onChange(value), label, size, key }) */
  componentsApi.register('segmented', p => {
    const el = h('div.segmented', { role: 'radiogroup', 'aria-label': p.label || null, class: p.size === 'lg' ? 'segmented-lg' : null });
    const opts = p.options || [];
    const buttons = opts.map(opt => h('button', { type: 'button', role: 'radio', dataset: { value: String(opt.value), key: p.key ? p.key + ':' + opt.value : undefined } },
      opt.dot ? h('i', { class: 'dot dot-' + opt.dot }) : null,
      opt.icon ? icons.get(opt.icon, { size: 14 }) : null,
      h('span', opt.label),
      opt.count !== undefined && opt.count !== null ? h('span.seg-count', String(opt.count)) : null));
    let value = p.value;
    function paint() {
      const found = opts.some(o => o.value === value);
      buttons.forEach((b, i) => {
        const on = opts[i].value === value;
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on || (!found && i === 0) ? 0 : -1;
      });
    }
    function select(i) { const v = opts[i].value; if (v === value) return; value = v; paint(); if (p.onChange) p.onChange(v); }
    buttons.forEach((b, i) => b.addEventListener('click', () => select(i)));
    radioKeys(el, buttons, select);
    el.append.apply(el, buttons);
    paint();
    el.getValue = () => value;
    el.setValue = v => { value = v; paint(); };
    return el;
  });

  /** scale({ min = 1, max = 10, value, onChange(v), label, lowLabel, highLabel, fill, key }) - 1..10 squares (radiogroup) */
  componentsApi.register('scale', p => {
    const min = Number.isInteger(p.min) ? p.min : 1, max = Number.isInteger(p.max) ? p.max : 10;
    let value = p.value;
    const n = max - min + 1;
    // phones: more than 7 squares go into two rows, so every square stays at least 44 px wide
    const group = h('div.scale', { role: 'radiogroup', 'aria-label': p.label || null, style: n > 7 ? { '--n': n, '--n-phone': Math.ceil(n / 2) } : { '--n': n } });
    const buttons = [];
    for (let v = min; v <= max; v++) buttons.push(h('button', { type: 'button', role: 'radio', dataset: { value: v, key: p.key ? p.key + ':' + v : undefined }, 'aria-label': p.label ? p.label + ' ' + v : null }, String(v)));
    function paint() {
      buttons.forEach((b, i) => {
        const v = min + i;
        b.setAttribute('aria-checked', v === value ? 'true' : 'false');
        b.classList.toggle('in-range', !!p.fill && value !== null && value !== undefined && v < value);
        b.tabIndex = v === value || ((value === null || value === undefined) && i === 0) ? 0 : -1;
      });
    }
    function select(i) { value = min + i; paint(); if (p.onChange) p.onChange(value); }
    buttons.forEach((b, i) => b.addEventListener('click', () => select(i)));
    radioKeys(group, buttons, select);
    group.append.apply(group, buttons);
    paint();
    const wrapEl = h('div.scale-wrap', group, p.lowLabel || p.highLabel ? h('div.scale-ends', { 'aria-hidden': 'true' }, h('span', p.lowLabel || ''), h('span', p.highLabel || '')) : null);
    wrapEl.getValue = () => value;
    wrapEl.setValue = v => { value = v; paint(); };
    return wrapEl;
  });

  /** dayToggles({ value: [0..6], onChange(days), label, min = 1 }) - square Po..Ne toggles (0 = Monday) */
  componentsApi.register('dayToggles', p => {
    let days = Array.isArray(p.value) ? p.value.slice() : [];
    const min = Number.isInteger(p.min) ? p.min : 1;
    const el = h('div.day-toggles', { role: 'group', 'aria-label': p.label || null });
    const buttons = [0, 1, 2, 3, 4, 5, 6].map(d => h('button.day-toggle', { type: 'button', 'aria-label': I18n.t('common.weekdayLong.' + d), dataset: { key: p.key ? p.key + ':' + d : undefined } }, I18n.t('common.weekdayMin.' + d)));
    function paint() { buttons.forEach((b, d) => b.setAttribute('aria-pressed', days.indexOf(d) >= 0 ? 'true' : 'false')); }
    buttons.forEach((b, d) => b.addEventListener('click', () => {
      const has = days.indexOf(d) >= 0;
      if (has && days.length <= min) { b.animate && !motion.prefersReduced() && b.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(3px)' }, { transform: 'none' }], { duration: 220 }); return; }
      days = has ? days.filter(x => x !== d) : days.concat([d]).sort((a, b2) => a - b2);
      paint();
      if (p.onChange) p.onChange(days.slice());
    }));
    el.append.apply(el, buttons);
    paint();
    el.getValue = () => days.slice();
    return el;
  });

  /** stepper({ value, min, max, step = 1, decimals = 0, unit, label, id, onChange(v) }) - [−] value [+] */
  componentsApi.register('stepper', p => {
    const step = p.step || 1, decimals = Number.isInteger(p.decimals) ? p.decimals : 0;
    const min = Number.isFinite(p.min) ? p.min : -Infinity, max = Number.isFinite(p.max) ? p.max : Infinity;
    let value = Number.isFinite(p.value) ? p.value : null;
    const show = v => (v === null ? '' : Format.number(v, { minDecimals: decimals, maxDecimals: decimals, grouping: false }));
    const input = h('input', { type: 'text', inputmode: 'decimal', id: p.id || null, 'aria-label': p.label || null, value: show(value), dataset: { key: p.key || undefined } });
    const minus = h('button', { type: 'button', 'aria-label': '−' + Format.number(step), tabindex: '-1' }, icons.get('minus', { size: 16 }));
    const plus = h('button', { type: 'button', 'aria-label': '+' + Format.number(step), tabindex: '-1' }, icons.get('plus', { size: 16 }));
    function set(v, notify) {
      const clamped = v === null ? null : Math.max(min, Math.min(max, v));
      value = clamped === null ? null : Number(clamped.toFixed(Math.max(decimals, 3)));
      input.value = show(value);
      minus.disabled = value !== null && value <= min;
      plus.disabled = value !== null && value >= max;
      if (notify && p.onChange) p.onChange(value);
    }
    minus.addEventListener('click', () => set((value === null ? (Number.isFinite(p.start) ? p.start : min) : value) - step, true));
    plus.addEventListener('click', () => set((value === null ? (Number.isFinite(p.start) ? p.start - step : min) : value) + step, true));
    input.addEventListener('keydown', e => { if (e.key === 'ArrowUp') { e.preventDefault(); plus.click(); } else if (e.key === 'ArrowDown') { e.preventDefault(); minus.click(); } });
    input.addEventListener('change', () => {
      const raw = input.value.trim().replace(/\s/g, '').replace(',', '.');
      if (!raw) { set(null, true); return; }
      const n = Number(raw);
      set(Number.isFinite(n) ? n : value, true);
    });
    const el = h('div.stepper', minus, input, p.unit ? h('span.stepper-unit', p.unit) : null, plus);
    set(value, false);
    el.input = input;
    el.getValue = () => value;
    el.setValue = v => set(v, false);
    return el;
  });

  /** switch({ checked, onChange(bool), label }) -> <label class="check-row"><input class="switch" role="switch"> label</label> */
  componentsApi.register('switch', p => {
    const input = h('input.switch', { type: 'checkbox', role: 'switch', checked: !!p.checked, dataset: { key: p.key || undefined } });
    input.addEventListener('change', () => p.onChange && p.onChange(input.checked));
    const el = h('label.check-row', input, h('span', p.label || ''));
    el.input = input;
    return el;
  });

  /** range({ value, min, max, step, label, id, onChange(v) }) - slider with accent fill */
  componentsApi.register('range', p => {
    const input = h('input.range', { type: 'range', min: p.min ?? 0, max: p.max ?? 10, step: p.step ?? 1, value: p.value ?? 0, id: p.id || null, 'aria-label': p.label || null, dataset: { key: p.key || undefined } });
    const paint = () => { const f = (Number(input.value) - Number(input.min)) / ((Number(input.max) - Number(input.min)) || 1); input.style.setProperty('--fill', (f * 100) + '%'); };
    input.addEventListener('input', () => { paint(); if (p.onChange) p.onChange(Number(input.value)); });
    paint();
    return input;
  });

  /** field({ label, control, hint, error, optional, id }) - label + control + hint/error, wired with aria */
  componentsApi.register('field', p => {
    const id = p.id || (p.control && p.control.id) || dom.uid('f');
    const target = p.control && (p.control.matches && p.control.matches('input, select, textarea') ? p.control : (p.control.input || (p.control.querySelector && p.control.querySelector('input, select, textarea'))));
    if (target && !target.id) target.id = id;
    const hintId = p.hint ? dom.uid('h') : null, errId = p.error ? dom.uid('e') : null;
    if (target) {
      const ids = [hintId, errId].filter(Boolean).join(' ');
      if (ids) target.setAttribute('aria-describedby', ids);
      if (p.error) target.setAttribute('aria-invalid', 'true');
    }
    return h('div.field',
      h('label.field-label', { for: target ? target.id : null }, p.label, p.optional ? h('span.opt', p.optional === true ? '' : p.optional) : null),
      p.control,
      p.hint ? h('p.field-hint', { id: hintId }, p.hint) : null,
      p.error ? h('p.field-error', { id: errId, role: 'alert' }, icons.get('warning'), h('span', p.error)) : null);
  });

  /** stat({ label, value, unit, sub, hot, small, countTo: { to, from, format } }) - stat tile */
  componentsApi.register('stat', p => {
    const valueEl = h('span.num', p.value === undefined || p.value === null ? Format.EMPTY : String(p.value));
    const el = h('div.stat', { class: [p.hot && 'stat-hot', p.small && 'stat-sm'] },
      h('span.stat-label', p.label),
      h('span.stat-value', valueEl, p.unit ? h('span.unit', ' ' + p.unit) : null),
      p.sub ? h('span.stat-sub', p.sub) : null);
    if (p.countTo && Number.isFinite(p.countTo.to)) {
      (root.requestAnimationFrame || setTimeout)(() => motion.countUp(valueEl, p.countTo.to, { from: p.countTo.from, format: p.countTo.format, delay: p.countTo.delay }));
    }
    return el;
  });

  /** empty({ icon, title, text, actions: [Node], center }) - empty state */
  componentsApi.register('empty', p => h('div.empty', { class: p.center ? 'empty-center' : null },
    p.icon ? h('span.empty-icon', icons.get(p.icon)) : null,
    p.title ? h('p.empty-title', p.title) : null,
    p.text ? h('p.empty-text', p.text) : null,
    p.actions && p.actions.length ? h('div.empty-actions', p.actions) : null));

  /** skeleton({ lines = 3, title = true, block }) - loading placeholder (aria-busy on the wrapper) */
  componentsApi.register('skeleton', p => {
    const el = h('div.skeleton', { 'aria-busy': 'true', 'aria-label': I18n.t('common.status.loading') });
    if (p.block) el.append(h('div.skel.skel-block'));
    if (p.title !== false && !p.block) el.append(h('div.skel.skel-title', { style: { marginBottom: '14px' } }));
    for (let i = 0; i < (p.lines === undefined ? 3 : p.lines); i++) el.append(h('div.skel.skel-line', { style: { width: (92 - i * 14) + '%' } }));
    return el;
  });

  /** typeTag({ type }) - series dot + localized run type */
  componentsApi.register('typeTag', p => h('span.type-tag', h('i', { class: 'dot dot-' + charts.groupOf(p.type) }), charts.typeLabel(p.type)));
  /** valueUnit({ value, unit, cls }) - '5,0 km' with the unit in small text */
  componentsApi.register('valueUnit', p => dom.val(p.value, p.unit, { cls: p.cls }));
  /** meter({ value, max, variant, size, label, animate }) - 10-segment meter */
  componentsApi.register('meter', p => charts.meter(p.value, p.max, p));
  /** legend({ groups, goal, plan }) */
  componentsApi.register('legend', p => charts.legend(p));
  /** callout({ kind: 'info'|'warn'|'danger'|'accent', icon, title, text, children }) */
  componentsApi.register('callout', p => h('div', { class: ['callout', p.kind ? 'callout-' + p.kind : null], role: p.kind === 'danger' ? 'alert' : null },
    icons.get(p.icon || (p.kind === 'warn' || p.kind === 'danger' ? 'warning' : 'info')),
    h('div', p.title ? h('b', p.title + ' ') : null, p.text || null, p.children || null)));
  /** placeholder({ title }) - what the stub page modules render until the real page lands */
  componentsApi.register('placeholder', p => componentsApi.create('empty', { icon: p.icon || 'info', title: p.title || t('ui.stub.title'), text: t('ui.stub.text') }));

  // ================================================================ actions + the shell's own dialogs
  const actionsApi = {
    /** register(name, fn(dataset, element)): handles clicks on any [data-action="name"] in the app */
    register(name, fn) { actionDefs.set(name, fn); },
    run(name, data, el) { const fn = actionDefs.get(name); if (fn) fn(data || {}, el || null); },
    has: name => actionDefs.has(name)
  };
  actionsApi.register('log-run', data => dialogsApi.open('run', { mode: 'new', date: data && data.date }));
  actionsApi.register('settings', data => dialogsApi.open('settings', { section: data && data.section }));
  actionsApi.register('profile', () => dialogsApi.open('settings', { section: 'profile' }));
  actionsApi.register('connection', () => dialogsApi.open('settings', { section: 'connections' }));
  actionsApi.register('toggle-theme', () => setTheme(state.theme === 'light' ? 'dark' : 'light'));
  actionsApi.register('more', () => dialogsApi.open('more'));
  actionsApi.register('navigate', data => navigate(data.page || 'home', { params: data.params ? JSON.parse(data.params) : null }));

  dialogsApi.register('more', {
    open() {
      const p = state.profile;
      let d = null;
      const go = fn => () => { d.close(); setTimeout(fn, 200); };
      const row = (icon, title, sub, run) => h('button.list-row', { type: 'button', onClick: run }, icons.get(icon),
        h('span.list-row-main', h('span.list-row-title', title), sub ? h('span.list-row-sub', sub) : null), icons.get('chevron-right', { className: 'ic-end', size: 16 }));
      const st = stravaStatus();
      const list = h('div.list',
        row('user', p.name || t('ui.profile.anonymous'), fmt.goal(p), go(() => dialogsApi.open('settings', { section: 'profile' }))),
        row('checklist', t('ui.nav.nutrition'), null, go(() => navigate('nutrition'))),
        row('settings', t('ui.nav.settings'), null, go(() => dialogsApi.open('settings'))),
        UI.account && UI.account.supported ? row('lock', t('account.more'), UI.account.status().signedIn ? UI.account.chip(UI.account.status()).label : t('account.moreOff'), go(() => dialogsApi.open('account', { mode: 'main' }))) : null,
        st.supported ? row('link', t('ui.strava.name'), st.connected ? (st.lastError || t('common.status.connected')) : t('ui.strava.connect'), go(() => dialogsApi.open('settings', { section: 'connections' }))) : null);
      const lang = componentsApi.create('segmented', {
        label: t('ui.more.language'), value: I18n.getLocale(),
        options: [{ value: 'cs', label: I18n.t('common.language.cs') }, { value: 'en', label: I18n.t('common.language.en') }],
        onChange: v => { d.close(); setLanguage(v); setTimeout(() => dialogsApi.open('more'), 220); }
      });
      const theme = componentsApi.create('switch', { checked: state.theme !== 'light', label: t('ui.more.darkMode'), onChange: v => setTheme(v ? 'dark' : 'light') });
      d = createDialog({
        title: t('ui.more.title'), kind: 'modal', size: 'sm', className: 'dlg-more',
        body: [list, h('div.more-prefs', { style: { display: 'flex', flexDirection: 'column', gap: '16px', marginTop: '18px' } },
          h('div.field', h('span.field-label', t('ui.more.language')), lang), theme)]
      });
      return d;
    }
  });

  function wireShell() {
    doc.addEventListener('click', e => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const navEl = e.target.closest && e.target.closest('[data-nav]');
      if (navEl) { e.preventDefault(); navigate(navEl.getAttribute('data-nav')); return; }
      const actEl = e.target.closest && e.target.closest('[data-action]');
      if (actEl && actionDefs.has(actEl.getAttribute('data-action'))) { e.preventDefault(); actionsApi.run(actEl.getAttribute('data-action'), Object.assign({}, actEl.dataset), actEl); }
    });
    root.addEventListener('hashchange', () => { const p = pageFromHash(); if (p && p !== currentPage) navigate(p, { fromHash: true }); });
    doc.addEventListener('keydown', e => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || dom.isTyping(e) || dialogStack.length) return;
      if (e.key === 'n' || e.key === 'N') { e.preventDefault(); actionsApi.run('log-run', {}); }
    });
    doc.addEventListener('visibilitychange', () => { if (!doc.hidden) checkToday(); else reportUpdateBusy(); });
    root.addEventListener('focus', checkToday);
    let resizeTimer = null;
    root.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(positionLane, 80); });
    const relayout = () => renderAll({ animate: false, reason: 'layout' });
    if (mqPhone.addEventListener) mqPhone.addEventListener('change', relayout);
    if (mqRail.addEventListener) mqRail.addEventListener('change', relayout);
  }

  function initBackButton() {
    if (Platform.kind !== 'android') return;
    const App = root.Capacitor && root.Capacitor.Plugins && root.Capacitor.Plugins.App;
    if (!App || typeof App.addListener !== 'function') return;
    App.addListener('backButton', () => {
      if (dialogStack.length) dialogsApi.close();
      else if (currentPage !== 'home') navigate('home');
      else if (typeof App.exitApp === 'function') App.exitApp();
    });
    // a second signal next to visibilitychange: back in the app -> due checks; leaving it -> the busy flag
    Promise.resolve().then(() => App.addListener('appStateChange', ev => { if (ev && ev.isActive) checkToday(); else reportUpdateBusy(); }))
      .catch(() => { /* an older shell without the event */ });
  }

  function showLoadNotices(report) {
    if (!report) return;
    const w = report.warnings || [];
    const count = code => w.filter(x => x.code === code).length;
    const messages = [];
    if (report.recoveredFromCorruption) messages.push(t(report.corruptKey ? 'store.notice.corrupt' : 'store.notice.corruptCopyFailed'));
    if (count('storage-read-failed')) messages.push(t('store.notice.storageReadFailed'));
    if (count('schema-newer')) messages.push(t('store.notice.schemaNewer'));
    if (count('training-restored')) messages.push(t('store.notice.trainingRestored'));
    if (copiesDropped) messages.push(t('store.notice.copiesDropped'));
    else if (count('migration-backup-failed')) messages.push(t('store.notice.migrationBackupFailed'));
    if (report.fromVersion === 1 && state.runHistory.length) messages.push(t('store.notice.migrated'));
    if (count('run-twins-merged')) messages.push(t('store.notice.runsMerged', { n: count('run-twins-merged') }));
    if (count('run-dropped')) messages.push(t('store.notice.runsDropped', { n: count('run-dropped') }));
    if (report.fromVersion === 1 && count('state-key-dropped') && readLS(Store.LEGACY_BACKUP_KEY)) messages.push(t('store.notice.legacyKept'));
    if (report.saveError) messages.push(t('store.error.' + report.saveError));
    if (!messages.length) return;
    loadNotice = { messages, kind: report.recoveredFromCorruption || report.saveError ? 'error' : 'info' };
    setTimeout(() => {
      const n = loadNotice;
      loadNotice = null;
      if (n) toast(n.messages.join(' '), { kind: n.kind, duration: n.kind === 'error' ? 12000 : 10000 });
    }, 600);
  }

  /** The device UI language mapped to VEYVO's locales (cs for Czech/Slovak, otherwise en). */
  function deviceLanguage() {
    const nav = root.navigator || {};
    const first = (Array.isArray(nav.languages) && nav.languages[0]) || nav.language || 'cs';
    return Format && typeof Format.normalizeLocale === 'function' ? Format.normalizeLocale(first, 'cs') : (/^(cs|sk)\b/i.test(first) ? 'cs' : 'en');
  }

  // ================================================================ plan engine actions (0.6, docs/plan-engine.md)
  // Every action goes through update() (save, re-render, 'state' event) and returns its result
  // ({ ok, errors?, ... }). Options are update() options and replace the defaults (toast: false: none).
  function act(mutator, defaults, options) {
    const o = Object.assign({}, defaults, options || {});
    if (o.toast === false) { delete o.toast; o.undo = !!(options && options.undo === true); }
    return update(mutator, o);
  }
  /** Runs several VeyvoStore edit results in order on one state; the first failure stops it. */
  function chain(s, steps) {
    let next = s;
    for (const step of steps) {
      if (!step) continue;
      const r = step(next);
      if (!r || !r.ok) return { ok: false, state: s, errors: (r && r.errors) || ['input-invalid'], result: r };
      next = r.state;
    }
    return { ok: true, state: next };
  }
  const trainingUndo = s => ({ op: 'training', before: clone(trainingOf(s)) });
  function proposalOf(p) {
    if (p && typeof p === 'object') return p;
    return (derived().proposals || []).find(x => x.key === p) || null;
  }
  /** Proposal kind -> the fitness entry source it records (pace changes only). */
  function fitnessSourceOf(p, s) {
    if (!p || !Number.isFinite(p.toScore)) return null; // a plan proposal (VeyvoPlanner.applyProposal)
    if (p.kind === 'initial') return 'initial';
    if (p.kind === 'trendUp') return 'trend';
    if (p.kind === 'retest') return 'retest';
    if (p.kind === 'anchorUp' || p.kind === 'anchorDown') {
      const ids = new Set(p.evidenceRunIds || []);
      return s.runHistory.some(r => ids.has(r.id) && r.type === 'race') ? 'race' : 'test';
    }
    return null;
  }
  /** The goal and plan inputs VeyvoPlanner.generate reads, from a state (the current one by default). */
  function generateInput(s, extra) {
    const st = s || state, today = (extra && extra.today) || todayKey;
    const tr = trainingOf(st);
    const runs = Runs.countedRuns(st.runHistory);
    // what was declared over 30 days ago is no basis for a new plan (plan setup asks for it again)
    const intake = typeof Store.freshIntake === 'function' ? Store.freshIntake(tr.intake, today) : tr.intake;
    let assessment = null;
    if (root.VeyvoFitness && typeof root.VeyvoFitness.assess === 'function') assessment = root.VeyvoFitness.assess({ runs, profile: st.profile, training: Object.assign({}, tr, { intake }), today });
    // previous: the plan being replaced, or the last one in the history (its race and its test day count); so what Settings edited on its inputs (hours, singles) carries over.
    // singles: the live switch of the plan wins over the intake, which keeps it once the plan has ended.
    const singles = tr.plan ? tr.plan.inputs.singles === true : tr.intake.singles === true;
    return Object.assign({ profile: st.profile, intake, safety: tr.safety, runs, today, assessment, previous: tr.plan || previousOf(tr.history), singles,
      recoveryLogs: st.recoveryLogs || [], dismissed: tr.dismissed || [] }, extra || {});
  }
  /** The last plan of the history as `previous`, or null; one given up over two weeks before its race does not count that race as run. */
  function previousOf(history) {
    const last = (history || []).slice().sort((a, b) => (String(a.endDate) < String(b.endDate) ? -1 : 1)).pop();
    if (!last) return null;
    const g = last.goal || {};
    const gaveUp = g.type === 'race' && Runs.isDateKey(g.raceDate) && Runs.isDateKey(last.endDate) && Runs.daysBetween(last.endDate, g.raceDate) > 14;
    return gaveUp ? Object.assign({}, last, { goal: { type: 'fitness', meters: null, raceDate: null, targetSeconds: null } }) : last;
  }
  /** Error codes of the store (strings) and of the planner ({ code, params }) in one shape. */
  function codedErrors(list) {
    const out = (Array.isArray(list) ? list : [list]).map(e => {
      if (typeof e === 'string' && e) return { code: e, params: {} };
      return e && typeof e === 'object' && typeof e.code === 'string' ? { code: e.code, params: e.params || {} } : null;
    }).filter(Boolean);
    return out.length ? out : [{ code: 'input-invalid', params: {} }];
  }
  /**
   * checkTestDate(date, { runs, today }?) -> null, or the error of a first-test day the runner picked:
   * 'test-date-invalid' (not a date, or outside VeyvoPlanner.testWindow(today, planStart); params { from, to }) or
   * 'test-date-blocked' (within 2 days after a hard workout, D10; params { date }).
   */
  function checkTestDate(date, options) {
    const o = options || {};
    const today = o.today || todayKey;
    const P = root.VeyvoPlanner;
    const rule = (P && P.PARAMS && P.PARAMS.test) || {};
    let range = { from: Runs.addDays(today, 1), to: Runs.addDays(today, rule.windowDays || 14) };
    if (P && typeof P.testWindow === 'function') range = P.testWindow(today, o.planStart);
    if (!Runs.isDateKey(date) || date < range.from || date > range.to) return { code: 'test-date-invalid', params: { from: range.from, to: range.to } };
    const gap = rule.gapAfterHardDays || 2, effort = rule.hardEffort || 8;
    const after = Runs.addDays(date, -gap);
    const hard = (o.runs || (state && state.runHistory) || []).some(r => r && Runs.isDateKey(r.date) && r.date >= after && r.date < date &&
      (Number(r.effort) >= effort || ['tempo', 'intervals', 'race', 'test5k'].indexOf(r.type) >= 0));
    return hard ? { code: 'test-date-blocked', params: { date } } : null;
  }
  /**
   * createState(s, input, today) -> { ok, state, plan, warnings, errors: [{ code, params }], undo }: the one
   * write behind "Vytvořit plán" (app.plan.create stores it); pure. input (everything optional):
   *   profile              patch for VeyvoStore.setProfile
   *   allOut               { runId: boolean } the runner's own answers "Byl to běh naplno a ve formě?"
   *   noRace               true for "Nemám závod": no race or test anchors THIS plan. No run is changed
   *                        (allOut is ignored) and no initial paces are accepted
   *   intake               patch for VeyvoStore.setIntake
   *   screening            [bool x 7] for VeyvoStore.recordScreening
   *   doctorConfirmed      true: "a doctor cleared me" (VeyvoStore.confirmSafety), after the screening
   *   firstMarathonAdvice  true: the one-time doctor recommendation was shown
   *   testDate, testKind, singles   the choices of VeyvoPlanner.generate (docs/plan-engine.md §4.1). A
   *                        testDate is checked (checkTestDate) when the plan gets a first test
   *   plan                 a plan to store instead of a generated one
   *   acceptInitial        { score, runIds }, or true: the candidate score and anchor runs of the
   *                        assessment when a race anchors the plan (no first test)
   * errors are always { code, params }: VeyvoStore codes, VeyvoPlanner.generate codes, 'planner-missing',
   * 'planner-failed', 'plan-invalid', 'test-date-invalid', 'test-date-blocked'. undo is one token that
   * takes back this action only (profile, all-out answers, training), not what changed since.
   */
  function createState(s, input, today) {
    const i = input || {};
    const day = today || todayKey;
    const on = { today: day };
    const undoSteps = [{ op: 'training', before: clone(trainingOf(s)) }];
    const fail = (errors, extra) => Object.assign({ ok: false, state: s, plan: null, warnings: [], errors: codedErrors(errors), undo: null }, extra || {});
    let next = s;
    const run = r => {
      if (!r || !r.ok) return codedErrors(r && r.errors);
      next = r.state;
      if (r.undo && r.undo.op !== 'training') undoSteps.push(r.undo);
      return null;
    };
    const steps = [];
    if (i.profile) steps.push(() => Store.setProfile(next, i.profile, on));
    if (i.allOut && i.noRace !== true) {
      Object.keys(i.allOut).forEach(id => {
        const r = next.runHistory.find(x => x.id === id);
        if (r && r.allOut !== i.allOut[id]) steps.push(() => Store.updateRun(next, id, { allOut: i.allOut[id] }, on));
      });
    }
    if (i.intake) steps.push(() => Store.setIntake(next, i.intake, on));
    if (i.screening) steps.push(() => Store.recordScreening(next, { answers: i.screening }, on));
    if (i.doctorConfirmed === true) steps.push(() => Store.confirmSafety(next, 'doctor', on));
    if (i.firstMarathonAdvice) steps.push(() => Store.recordFirstMarathonAdvice(next, on));
    for (const step of steps) { const errors = run(step()); if (errors) return fail(errors); }

    const P = root.VeyvoPlanner;
    const choices = { today: day };
    ['testDate', 'testKind', 'singles'].forEach(k => { if (i[k] !== undefined && i[k] !== null) choices[k] = i[k]; });
    let plan = i.plan || null, warnings = [], assessment = null, gi = null;
    try {
      gi = generateInput(next, choices);
      assessment = gi.assessment;
      if (i.noRace === true && assessment) assessment = gi.assessment = Object.assign({}, assessment, { anchor: null, candidateScore: null });
      if (!plan) {
        if (!P || typeof P.generate !== 'function') return fail('planner-missing');
        const g = P.generate(gi);
        if (!g || !g.ok || !g.plan) return fail(g && g.errors && g.errors.length ? g.errors : 'plan-invalid', { warnings: (g && g.warnings) || [] });
        plan = g.plan;
        warnings = g.warnings || [];
      }
    } catch (err) {
      console.error('VeyvoUI.app.plan: the plan could not be generated', err);
      return fail('planner-failed');
    }
    if (plan && plan.test && typeof plan.test.sessionId === 'string') {
      const at = plan.test.sessionId.slice(5);
      const picked = choices.testDate !== undefined ? choices.testDate : null;
      /** A day outside the window is still fine when the planner itself would pick it (after a break or a race it lies behind it). */
      const ownPick = date => {
        try {
          const own = P.generate(Object.assign({}, gi, { testDate: null })).plan;
          return own && own.test && own.test.sessionId === 'plan-' + date ? own : null;
        } catch (err) { return null; }
      };
      if (picked !== null) {
        const bad = checkTestDate(picked, { runs: next.runHistory, today: day, planStart: plan.startDate });
        const own = bad && bad.code === 'test-date-invalid' && !i.plan ? ownPick(picked) : null;
        if (bad && !own) return fail([bad], { warnings });
        if (own) plan = own;
        else if (picked !== at) return fail([{ code: 'test-date-invalid', params: { date: picked } }], { warnings });
      } else if (i.plan) {
        const bad = checkTestDate(at, { runs: [], today: day, planStart: plan.startDate });
        if (bad && !ownPick(at)) return fail([bad], { warnings });
      }
    }
    let errors = run(Store.startPlan(next, plan, on));
    if (errors) return fail(errors, { warnings });
    let initial = i.noRace === true ? null : i.acceptInitial || null;
    if (initial === true) {
      const a = assessment;
      initial = a && a.status === 'anchored' && a.anchor && Number.isFinite(a.candidateScore) && !next.training.plan.test
        ? { score: a.candidateScore, runIds: [a.anchor.primary.runId].concat(a.anchor.secondary ? [a.anchor.secondary.runId] : []),
          fromMeters: a.anchor.primary.meters, weeklyKm: root.VeyvoFitness.basisKm(Runs.countedRuns(next.runHistory), day, next.training.intake) } : null;
    }
    if (initial) {
      errors = run(Store.acceptFitness(next, { score: initial.score, source: 'initial', runIds: initial.runIds || [], fromMeters: initial.fromMeters, weeklyKm: initial.weeklyKm }, on));
      if (errors) return fail(errors, { warnings });
    }
    return { ok: true, state: next, plan: next.training.plan, warnings, errors: [], undo: { op: 'batch', steps: undoSteps } };
  }

  /** Pure part of app.plan.confirmTestRun: a store result with one undo. Errors: run-not-found, test-time-required, test-time-invalid, or the store's. */
  function confirmTestRun(s, runId, o) {
    const run = (s.runHistory || []).find(r => r.id === runId);
    const fail = errors => ({ ok: false, state: s, errors, undo: null });
    if (!run) return fail(['run-not-found']);
    const on = { today: o.today };
    if (o.kind === 'talkTest') return Store.updateRun(s, runId, { planSessionId: o.sessionId }, on);
    const patch = { type: 'test5k', allOut: true, planSessionId: o.sessionId };
    if (run.distance >= 4.95 && run.distance <= 5.2) return Store.updateRun(s, runId, patch, on);
    if (run.distance < 4.95) return fail(['test-too-short']);
    const seconds = Number(o.seconds);
    if (!(seconds > 0)) return fail(['test-time-required']);
    const restKm = Math.round((run.distance - 5) * 1000) / 1000, restSeconds = run.movingSeconds - seconds;
    if (seconds < 600 || restSeconds < restKm * 120) return fail(['test-time-invalid']);
    const a = Store.updateRun(s, runId, { distance: restKm, movingSeconds: restSeconds, type: 'easy', effort: null, planSessionId: null, allOut: null }, on);
    if (!a.ok) return a;
    const b = Store.addRun(a.state, Object.assign({ date: run.date, distance: 5, movingSeconds: seconds, separate: true, note: '' }, run.effort ? { effort: run.effort } : {}, patch), Object.assign({ nowMs: o.nowMs }, on));
    if (!b.ok) return fail(b.errors);
    return { ok: true, state: b.state, run: b.run, errors: [], undo: { op: 'batch', steps: [a.undo, b.undo] } };
  }

  /** The newest day (under 14 days old) on which an all-out test of the active plan may have been run, or null (VeyvoPlanner.recentAttempt). */
  function attemptedOf(s) {
    const st = s || state, P = root.VeyvoPlanner;
    if (!st || !P || typeof P.recentAttempt !== 'function') return null;
    const tr = trainingOf(st);
    if (!tr.plan) return null;
    try {
      const d = derived();
      return P.recentAttempt({ plan: tr.plan, assessment: d.fitness, runs: Runs.countedRuns(st.runHistory), training: tr, profile: st.profile, recoveryLogs: st.recoveryLogs || [], today: todayKey });
    } catch (err) { console.error('VeyvoUI.app: VeyvoPlanner.recentAttempt failed', err); return null; }
  }

  const planApi = {
    /** setGoal(patch): profile goal fields (goalType, raceDate, birthYear, goalDistanceKm, targetSeconds, ...) via VeyvoStore.setProfile. */
    setGoal: (patch, o) => act(s => Store.setProfile(s, patch, { today: todayKey }), { reason: 'goal', toast: t('store.notice.profileSaved'), undo: true }, o),
    /** setIntake(patch): training.intake via VeyvoStore.setIntake (at = today). */
    setIntake: (patch, o) => act(s => Store.setIntake(s, patch, { today: todayKey }), { reason: 'intake', toast: t('store.notice.intakeSaved') }, o),
    /** recordScreening(answers [bool x 7]): the health questions (docs/plan-engine.md §8). */
    recordScreening: (answers, o) => act(s => Store.recordScreening(s, { answers }, { today: todayKey }), { reason: 'screening', toast: t('store.notice.screeningSaved') }, o),
    /** confirmSafety('pain' | 'doctor'): "the pain is gone" / "a doctor cleared me" (VeyvoStore.confirmSafety). */
    confirmSafety: (what, o) => act(s => Store.confirmSafety(s, what, { today: todayKey }), { reason: 'safety-confirm', toast: t('store.notice.' + (what === 'pain' ? 'painCleared' : 'doctorConfirmed')), undo: true }, o),
    /**
     * confirmTestRun(runId, { seconds? }) -> "Byl to ten test?" yes: the run of the test day is the 5 km test. A run
     * longer than the 5 km (warm-up in one recording) needs the 5 km time: it is split into the test (5 km, separate)
     * and the rest, so no kilometre is lost; one Undo takes it all back. A talk test only gets its link.
     */
    confirmTestRun(runId, o) {
      const test = (derived().plan || {}).test || {};
      return act(s => {
        const r = confirmTestRun(s, runId, { sessionId: test.sessionId, kind: test.kind, seconds: o && o.seconds, today: todayKey, nowMs: Date.now() });
        return r;
      }, { reason: 'test-confirm', toast: t('store.notice.testConfirmed'), undo: true });
    },
    /** rejectTestRun(runId) -> "Byl to ten test?" no: not asked again (training.dismissed 'testRun:<runId>'). */
    rejectTestRun: (runId, o) => act(s => Store.declineProposal(s, 'testRun:' + runId, { today: todayKey }), { reason: 'test-reject', toast: t('store.notice.testRejected'), undo: true }, o),
    /** recentAttempt() -> the day a run on a test day of this plan is remembered by, or null (docs/plan-engine.md §14.17). */
    recentAttempt: () => attemptedOf(),
    /** testMissed(date) -> "Proběhl test?" no: there was none on that day (training.dismissed 'testMissed:<date>'); the plan moves it. */
    testMissed: (date, o) => act(s => Store.declineProposal(s, 'testMissed:' + date, { today: todayKey }), { reason: 'test-missed', toast: t('store.notice.testMissed'), undo: true }, o),
    /** recordFirstMarathonAdvice(): the one-time doctor recommendation was shown today. */
    recordFirstMarathonAdvice: o => act(s => Store.recordFirstMarathonAdvice(s, { today: todayKey }), { reason: 'screening', render: 'shell' }, o),
    /**
     * generate(extra?) -> VeyvoPlanner.generate(...) for the current state (nothing is stored); null without a planner.
     * extra: the generate options of docs/plan-engine.md §4.1 (testDate, testKind, singles).
     */
    generate(extra) {
      const P = root.VeyvoPlanner;
      if (!P || typeof P.generate !== 'function') return null;
      return P.generate(generateInput(state, extra));
    },
    /**
     * create(input, options?) -> { ok, state, plan, warnings, errors: [{ code, params }] }: everything plan setup
     * decides in ONE update with one Undo (see createState for input and the error codes; a failed save
     * adds 'storage-full'). plan: the stored plan, null when it failed (then nothing was changed).
     */
    create(input, o) {
      let made = null;
      const res = act(s => { made = createState(s, input, todayKey); return made; }, { reason: 'plan-create', toast: t('store.notice.planCreated'), undo: true }, o);
      return Object.assign({}, res, { plan: res.ok ? state.training.plan : null, warnings: (made && made.warnings) || [], errors: res.ok ? [] : codedErrors(made && !made.ok ? made.errors : res.errors) });
    },
    createState,
    checkTestDate,
    /**
     * acceptProposal(proposal | key, { date?, option?, ...update options }): a pace proposal records acceptFitness
     * (the score with its basis, Proposal.action) and is not offered again (one Undo restores both). A plan
     * proposal (retest: `date`; realign; doseIncrease: `option`) changes the stored plan in place
     * (VeyvoPlanner.applyProposal + VeyvoStore.updatePlan), also with one Undo; errors are applyProposal's or the store's.
     */
    acceptProposal(p, o) {
      const proposal = proposalOf(p);
      if (!proposal) return { ok: false, errors: ['proposal-invalid'], state };
      const source = fitnessSourceOf(proposal, state);
      const opts = Object.assign({}, o);
      const { date, option } = opts;
      delete opts.date;
      delete opts.option;
      if (!source) {
        const P = root.VeyvoPlanner;
        if (!P || typeof P.applyProposal !== 'function') return { ok: false, errors: ['planner-missing'], state };
        const a = proposal.action || {};
        const toast = a.type === 'scheduleTest' ? t('store.notice.testScheduled', { date: fmt.date(date || a.date, 'dayMonth') })
          : a.type === 'realign' ? t('store.notice.planRealigned') : t('store.notice.planUpdated');
        return act(s => {
          // a run on a test day of the plan as it is now must stay remembered in the changed one
          const r = P.applyProposal({ plan: trainingOf(s).plan, proposal, date, option, today: todayKey, attempted: attemptedOf(s) });
          return r.ok ? Store.updatePlan(s, r.plan, { today: todayKey }) : { ok: false, state: s, errors: [r.error] };
        }, { reason: 'proposal-accept', toast, undo: true }, opts);
      }
      const a = proposal.action || {};
      return act(s => {
        const r = chain(s, [
          x => Store.acceptFitness(x, { score: proposal.toScore, source, runIds: proposal.evidenceRunIds || [], fromMeters: a.fromMeters, weeklyKm: a.weeklyKm }, { today: todayKey }),
          x => Store.declineProposal(x, proposal.key, { today: todayKey })
        ]);
        return r.ok ? Object.assign(r, { undo: trainingUndo(s) }) : r;
      }, { reason: 'proposal-accept', toast: t('store.notice.pacesUpdated'), undo: true }, opts);
    },
    /** declineProposal(proposal | key): "Ponechat současná" - the key is not offered again. */
    declineProposal(p, o) {
      const key = p && typeof p === 'object' ? p.key : p;
      const proposal = proposalOf(p);
      const plan = !!proposal && !Number.isFinite(proposal.toScore);
      return act(s => Store.declineProposal(s, key, { today: todayKey }), { reason: 'proposal-decline', toast: t(plan ? 'store.notice.planDeclined' : 'store.notice.proposalDeclined'), undo: true }, o);
    },
    /** revertPaces(): back to the score before the last accepted change (acceptFitness source 'revert'). */
    revertPaces: o => act(s => Store.acceptFitness(s, { source: 'revert' }, { today: todayKey }), { reason: 'paces-revert', toast: t('store.notice.pacesReverted'), undo: true }, o),
    /** addOverride({ date, kind: 'skip'|'move'|'shorten'|'easy'|'rest'|'keepVolume', to?, reason? }) */
    addOverride: (override, o) => act(s => Store.addOverride(s, override, { today: todayKey }), { reason: 'override', toast: t('store.notice.overrideSaved'), undo: true }, o),
    /** removeOverride(date, kind?) */
    removeOverride: (date, kind, o) => act(s => Store.removeOverride(s, date, kind), { reason: 'override', toast: t('store.notice.overrideRemoved'), undo: true }, o),
    /** archive(): "Ukončit plán" - the active plan moves into history. */
    archive: o => act(s => Store.archivePlan(s, { today: todayKey, attempted: attemptedOf(s) }), { reason: 'plan-archive', toast: t('store.notice.planArchived'), undo: true }, o),
    /** runFeedback(runId, { feel, completion, pain, course, allOut, planSessionId, effort, averageHeartrate, maxHeartrate, ... }) */
    runFeedback: (runId, patch, o) => act(s => Store.updateRun(s, runId, patch, { today: todayKey }), { reason: 'run-feedback', toast: t('store.notice.runUpdated'), undo: true }, o),
    /** readiness(log): today's readiness check-in (VeyvoStore.upsertRecovery; readiness, ill, pain, restingHr, ...). */
    readiness: (log, o) => act(s => Store.upsertRecovery(s, Object.assign({ date: todayKey }, log), { today: todayKey }), { reason: 'readiness', render: true }, o),
    /** predictionsDue(state?, today?) - the pure bookkeeping helper (tests, diagnostics). */
    predictionsDue: (s, today, opts) => predictionsDue(s || state, today || todayKey, opts),
    accuracyOf
  };

  // data-action shortcuts for plan buttons: data-proposal carries the proposal key, data-date / data-kind / data-to the override.
  actionsApi.register('plan-setup', data => dialogsApi.open('planSetup', { reason: (data && data.reason) || 'settings' }));
  actionsApi.register('proposal-accept', data => planApi.acceptProposal(data.proposal));
  actionsApi.register('proposal-decline', data => planApi.declineProposal(data.proposal));
  actionsApi.register('paces-revert', () => planApi.revertPaces());
  actionsApi.register('plan-override', data => planApi.addOverride({ date: data.date, kind: data.kind, to: data.to || undefined, reason: data.reason || undefined }));
  actionsApi.register('plan-override-remove', data => planApi.removeOverride(data.date, data.kind || undefined));

  // ================================================================ start
  function start() {
    if (started) return api;
    started = true;
    const html = doc.documentElement;
    html.dataset.platform = Platform.kind;
    html.dataset.channel = buildInfo().channel;
    try {
      // dev hooks (screenshots/tests): ?today=YYYY-MM-DD pins the date, ?motion=off freezes motion
      const query = new root.URLSearchParams(root.location.search);
      const q = query.get('today');
      if (q && Runs.isDateKey(q)) todayOverride = q;
      if (query.get('motion') === 'off') html.dataset.motion = 'off';
    } catch (e) { /* no query string */ }
    todayKey = computeToday();
    let freshInstall = false;
    try { freshInstall = storage.getItem('veyvo-state') === null; } catch (e) { /* storage unavailable */ }
    loadReport = Store.load(storage, {});
    pendingRestore = loadReport.restoredKey || null;
    state = deepFreeze(loadReport.state);
    // A brand-new install on a phone starts in the phone's language (cs/sk -> Czech, anything else -> English).
    // Existing data and the desktop app keep their saved language (Czech by default).
    const preferred = freshInstall && (Platform.kind === 'android' || Platform.kind === 'ios') ? deviceLanguage() : null;
    if (preferred && preferred !== state.language) {
      state = deepFreeze(Object.assign({}, state, { language: preferred }));
      loadReport = Object.assign({}, loadReport, { needsSave: true });
    }
    if (loadReport.needsSave) {
      const saved = saveState(state);
      if (!saved.ok) loadReport = Object.assign({}, loadReport, { saveError: saved.error });
    }
    if (typeof Platform.registerMessages === 'function') Platform.registerMessages(I18n);
    I18n.setLocale(state.language);
    html.lang = state.language;
    applyTheme(state.theme);
    cacheShell();
    icons.hydrate(doc.body);
    wireShell();
    navigate(pageFromHash() || 'home', { animate: true, focus: false, fromHash: false });
    ready = true;
    html.classList.add('is-ready');
    scheduleMidnight();
    showLoadNotices(loadReport);
    initStrava();
    initUpdates();
    initBackButton();
    maybeBackup();
    // Frozen predictions (docs/plan-engine.md §7.4): at start, on a new day and shortly after a change.
    on('today', () => maybeFreezePredictions());
    on('state', ev => { if (!ev || ev.reason !== 'predictions') scheduleFreeze(); });
    maybeFreezePredictions();
    if (!state.profile.onboarded && !state.runHistory.length && dialogDefs.has('onboarding')) setTimeout(() => dialogsApi.open('onboarding', {}), 350);
    emit('ready', api);
    return api;
  }

  const api = {
    start,
    isReady: () => ready,
    state: () => state,
    update,
    derived,
    today: () => todayKey,
    t,
    navigate,
    page: () => currentPage,
    params: () => pageParams,
    refresh: opts => renderAll(Object.assign({ animate: false, reason: 'refresh' }, opts || {})),
    pages: pagesApi,
    dialogs: dialogsApi,
    components: componentsApi,
    actions: actionsApi,
    toast,
    undoIdle,
    confirm,
    setTheme,
    setLanguage,
    theme: () => (state ? state.theme : 'dark'),
    language: () => I18n.getLocale(),
    isPhone: () => mqPhone.matches,
    /** { channel: 'github' | 'play' | 'appstore', store }: a store build hides the updater, Strava and Windows/APK wording. */
    get build() { return buildInfo(); },
    strava: {
      get supported() { return !!(Platform.strava && Platform.strava.supported); },
      status: stravaStatus, sync: stravaSync, connect: stravaConnect, disconnect: stravaDisconnect, refresh: stravaRefresh,
      toRun: stravaToRun
    },
    updates: {
      get supported() { return !!(Platform.updates && Platform.updates.supported); },
      status: () => updateStatus,
      /** the per-device "Automatické aktualizace" switch (Windows and the Android updater) */
      get auto() { return updateAuto; },
      /** 'desktop' | 'portable' | 'development' | 'native' | 'browser' | 'none'; null until the updater answered (Android) */
      get mode() { return updateMode || (!(Platform.updates && Platform.updates.supported) ? 'none' : Platform.kind === 'desktop' ? 'desktop' : null); },
      /** how a ready update installs: 'restart' | 'silent' | 'needs-permission' | 'confirm' | null */
      get installMode() { return updateInstall; },
      /** Android 12+: updates can install without a system dialog once the permission is given */
      get silentCapable() { return updateSilentCapable; },
      check: () => (Platform.kind === 'android' ? runUpdateCheck(true) : Platform.updates.check({ manual: true })),
      install: () => installFlow(),
      setAuto: setUpdateAuto
    },
    storage: { get: readLS, set: writeLS },
    /** backupStatus(): { ok, path | error, at } of the latest daily backup this session, or null. */
    backupStatus: () => backupLast,
    errorText,
    /** deriveFrom(state, today): the derived fields for any v3 state (tests; the app uses derived()). */
    confirmTestRunState: confirmTestRun,
    deriveFrom: (s, today) => computeDerived(s, today),
    /** plan engine actions (0.6): setGoal, setIntake, recordScreening, recordFirstMarathonAdvice, generate, create,
     *  createState, checkTestDate, acceptProposal, declineProposal, revertPaces, addOverride, removeOverride, archive, runFeedback, readiness */
    plan: planApi,
    /** predictionsDue(state, today, { materialized }?) -> { freeze, attach } (pure; docs/plan-engine.md §7.4) */
    predictionsDue,
    /** accuracyOf(predictions) -> derived.accuracy (pure) */
    accuracyOf,
    on,
    MESSAGES
  };
  UI.app = api;
})(globalThis);
