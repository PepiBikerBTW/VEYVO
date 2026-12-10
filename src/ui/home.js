/*
 * ui/home.js - Přehled / Overview page (concept A "Track" + D's today headline).
 *
 * Order on desktop: today headline -> [goal lanes hero | next run card] -> recovery check-in ->
 * this week lane strip -> [recent runs | weekly volume]. Phone (<= 760 px): headline -> next run ->
 * goal -> recovery -> week (horizontal scroll snap) -> recent runs as cards -> volume.
 * No runs yet: headline + one setup card (onboarding or the first run) + the week skeleton.
 *
 * Every number comes from app.derived() (VeyvoRuns / VeyvoTraining / VeyvoWorkouts); nothing is
 * invented. Texts: i18n namespace 'home' (cs + en). CSS: styles/pages/home.css (prefix home-).
 *
 * Dialogs used (registered names from docs/ui-architecture.md):
 *   workout    { workout, date, templateId }        "Do hodinek" / planned day / test 5 km
 *   run        { mode: 'new', date, prefill }       "Zapsat výsledek", past empty running day
 *   run        { mode: 'edit', runId }              done day, recent run row (run detail)
 *   recovery   { date }                             recovery fallback strip
 *   onboarding {}                                   setup card
 *   settings   { section: 'profile' }               goal edit / new goal
 *
 * Pure helpers for tests: VeyvoUI.home.{ focusSession, headline, noteTag, figure, weekPlannedKm,
 * runTypeForTemplate, recoveryReasons }.
 */
(function (root) {
  'use strict';

  const UI = root.VeyvoUI;
  const app = UI.app;
  const I18n = root.VeyvoI18n;
  const Runs = root.VeyvoRuns;
  const Training = root.VeyvoTraining;
  const Workouts = root.VeyvoWorkouts;

  // ================================================================ texts (namespace 'home')
  const MESSAGES = {
    cs: {
      label: 'Dnešek',
      headline: {
        welcome: 'Vítej ve VEYVO.',
        welcomeSub: 'Zadej svůj cíl a dny, kdy můžeš běhat. Přehled se pak plní tvými běhy.',
        planReady: 'Plán je připravený.', planReadySub: 'Začíná tím, co vidíš níže. Každý běh, který zapíšeš, plán zpřesní.',
        noRuns: 'Zatím tu není žádný běh.',
        noRunsSub: 'Zapiš první běh ručně nebo připoj Stravu. Cíl, plán i grafy se spočítají z tvých dat.',
        noRunsSubLocal: 'Zapiš první běh ručně nebo obnov zálohu z Windows. Cíl, plán i grafy se spočítají z tvých dat.',
        noRunsSubStore: 'Zapiš první běh ručně nebo obnov zálohu VEYVO. Cíl, plán i grafy se spočítají z tvých dat.',
        loggedToday: 'Dnešní běh je zapsaný.',
        runToday: 'Dnes běžíš: {what}.',
        restAdvised: 'Dnes raději odpočívej.',
        recover: 'Teď si dej volno.',
        free: 'Dnes máš volno.',
        next: 'Další běh {when}.'
      },
      what: { km: '{km} km lehce', minutes: '{min}–{max} min lehce' },
      when: { tomorrow: 'zítra', dated: '{weekday} {date}' },
      sub: {
        last: 'Naposledy {date}: {type}, {distance} za {time}.',
        lastBest: 'Naposledy {date}: {type}, {distance} za {time}, tvůj nejlepší čas.',
        today: '{type}: {distance} za {time}.',
        todayEffort: '{type}: {distance} za {time}, úsilí {effort}/10.',
        checkin: 'Podle dnešního check-inu: {reasons}. Běh klidně zkrať nebo posuň.',
        recover: 'Poslední běh byl na maximum. Další zařaď, až se tělo zotaví.'
      },
      reason: { fatigue: 'únava {n}/10', soreness: 'bolest svalů {n}/10', both: '{a} a {b}' },
      goal: {
        eyebrow: 'Cíl',
        bestFrom: 'nejlepší čas z {date}',
        best: 'Tvůj nejlepší čas',
        bestAt: 'Nejlepší čas na {distance} km',
        target: 'Cíl',
        gap: 'chybí do cíle',
        bestPace: 'Tempo nejlepšího běhu',
        neededPace: 'Potřebné tempo',
        faster: 'o {s} s/km rychleji',
        improvement: 'Zlepšení od {date}',
        over: 'za {days}',
        attempts: 'Měřené pokusy',
        since: 'první {date}',
        reached: 'Cíl splněn',
        under: 'o {s} s pod cílem',
        exact: 'přesně na cílový čas',
        newGoal: 'Nastav nový cíl',
        edit: 'Upravit cíl',
        emptyTitle: 'Změř si výchozí čas na {distance} km.',
        fastestPace: 'Nejrychlejší tempo zatím',
        longest: 'Nejdelší běh',
        empty5k: 'Zaběhni 5 km naplno. Z výsledku uvidíš, kolik ti chybí do cíle, a podle něj se spočítají tempa tréninků.',
        emptyOther: 'Zapiš běh nebo závod na {distance} km a uvidíš, kolik ti chybí do cíle.',
        emptyQuestions: 'Výchozí čas dá závod nebo test naplno na 5 km. Než poběžíš naplno, odpověz na 7 otázek o zdraví.',
        questions: 'Projít zdravotní otázky',
        emptyEasyTitle: 'Nejdřív klidně a pravidelně.',
        emptyEasy: 'Cílový čas zatím nech stranou. Nejdřív stačí běhat pravidelně a v klidu.',
        emptyNow: 'Výchozí čas dá závod nebo test naplno na 5 km. Teď na něj není vhodná chvíle.',
        emptyPlanTest: 'Výchozí čas změříš testem naplno, který máš v plánu {when}.',
        emptyPlanTestAny: 'Výchozí čas změříš testem, který máš v plánu.',
        emptyPlanTalk: 'Tvůj plán má {when} vlastní test. Druhý test naplno k němu nepřidáváme.',
        emptyPlanConfirm: 'Test z plánu máš zapsaný. Výsledek potvrdíš v plánu.',
        fitnessAt: 'test na {distance} km',
        test5k: 'Zaběhni test 5 km',
        logRun: 'Zapsat běh',
        noTarget: 'bez cílového času'
      },
      next: {
        eyebrow: 'Další běh',
        eyebrowToday: 'Dnešní běh',
        today: 'Dnes',
        restTitle: 'Odpočinek',
        restFigure: 'Volno',
        returnTitle: 'Návrat po pauze',
        easy: 'Lehký běh v tempu {fast}–{slow} /km. Má být pohodový, v klidu u něj jde mluvit.',
        easyFeel: 'Lehký běh pohodovým tempem podle pocitu.',
        back: 'Od posledního běhu uplynulo {days}. Vrať se volně: {min}–{max} min podle pocitu, bez hlídání tempa.',
        rest: 'Poslední běh byl na maximum (úsilí 10/10). Dej si volno a další běh zařaď, až se tělo zotaví.',
        basisFive: 'Tempa vycházejí z pětky {date} za {time}.',
        basisRun: 'Tempa vycházejí z běhu {date} ({pace}).',
        none: 'Další běh se naplánuje podle tvého příštího zapsaného běhu.',
        after: 'Po posledním běhu',
        effort: 'úsilí {n}/10',
        toWatch: 'Do hodinek',
        log: 'Zapsat výsledek',
        scheduled: 'Naplánováno',
        scheduledHint: 'Výsledek zapíšeš v den běhu.',
        openPlan: 'Otevřít plán',
        targetReps: 'Úseky {fast}–{slow} /km',
        targetPace: 'Tempo {fast}–{slow} /km',
        targetHr: 'Tep do {bpm} tep/min',
        targetFinish: 'Závěr {km} km {fast}–{slow} /km',
        targetSegments: 'Úseky {reps}× {km} km {fast}–{slow} /km',
        warnTitle: 'Zvaž odpočinek.',
        warn: 'Dnešní check-in: {reasons}.'
      },
      week: {
        title: 'Tento týden',
        label: 'Dny tohoto týdne',
        done: 'odběhnuto',
        planned: 'v plánu',
        today: 'Dnes',
        plan: 'Plán',
        rest: 'Volno',
        runDay: 'Běžecký den',
        missed: 'Bez záznamu',
        recovery: 'regenerace zapsaná',
        ariaDone: '{day}: {text}. Otevřít běh.',
        ariaLog: '{day}: {text}. Zapsat běh.',
        ariaPlan: '{day}: v plánu {text}. Otevřít trénink.',
        ariaDay: '{day}: {text}.'
      },
      runs: {
        title: 'Poslední běhy', duplicate: 'dvojí záznam', duplicateTitle: 'Stejný běh je v deníku dvakrát, počítá se jednou.',
        all: 'Všechny běhy',
        date: 'Datum',
        type: 'Typ',
        distance: 'Vzdálenost',
        time: 'Čas',
        pace: 'Tempo',
        effort: 'Úsilí',
        open: 'Otevřít běh z {date}',
        effortAria: 'úsilí {n} z 10',
        noEffort: 'úsilí nezapsáno'
      },
      notes: {
        personalBest5k: 'Osobní rekord',
        firstFiveK: 'První pětka',
        goal: 'Cíl splněn',
        checkpoint: 'Pod {time}',
        firstOver10k: 'První přes 10 km',
        longestRun: 'Nejdelší běh',
        distanceMilestone: '{km} km celkem',
        firstRun: 'První běh'
      },
      volume: { title: 'Objem po týdnech', unit: 'km', done: 'Odběhnuto', planned: 'V plánu' },
      rec: {
        title: 'Regenerace dnes',
        ask: 'Jak se dnes cítíš?',
        logged: 'Zapsáno',
        edit: 'Upravit',
        add: 'Zapsat regeneraci',
        outOf: '/10'
      },
      setup: {
        eyebrow: 'První kroky',
        title: 'Nastav si VEYVO',
        titleRuns: 'Zapiš svůj první běh',
        text: 'Tři krátké kroky a přehled začne pracovat s tvými daty: cíl, první běh a denní check-in.',
        start: 'Začít nastavení',
        firstRun: 'Zapsat první běh',
        step1: 'Cíl a běžecké dny',
        step1Text: 'Na jakou vzdálenost, za jaký čas a ve které dny můžeš běhat.',
        step2: 'První běh',
        step2Text: 'Zapiš běh ručně, nebo ho načti ze Stravy.',
        step2TextLocal: 'Zapiš běh ručně, nebo obnov zálohu z Windows v Nastavení › Data.',
        step2TextStore: 'Zapiš běh ručně, nebo obnov zálohu VEYVO v Nastavení › Data.',
        step3: 'Denní check-in',
        step3Text: 'Spánek, únava a bolest svalů. Podle nich se upraví doporučení.',
        done: 'Hotovo'
      },
      plan: {
        finish: 'Jak dopadl závod?', finishText: 'Zapiš výsledek závodu. VEYVO podle něj upraví tempa a ukáže, jak přesný byl odhad.', finishLog: 'Zapsat výsledek závodu',
        raceTime: 'Doporučený čas {time}, tempo {pace} /km', approx: 'asi',
        weekPhase: 'Týden {n} · {phase}',
        key: 'Klíčový trénink',
        test: 'Test', race: 'Závod',
        softened: 'Upraveno podle dnešní připravenosti.',
        minutes: '{min} min',
        logAria: 'Zapsat výsledek: {name}',
        proposal: {
          pace: 'Nová tempa k potvrzení',
          other: 'Návrh úpravy plánu',
          text: 'Tempa se změní, jen když je potvrdíš. Podívej se na návrh v plánu.',
          textOther: 'Plán navrhuje změnu. Rozhodni se v plánu.',
          open: 'Otevřít plán'
        },
        countdown: { weeks: 'závod za {weeks}', days: 'závod {when}', today: 'závod je dnes', past: 'závod proběhl' },
        block: 'Blok {n}',
        blockTest: 'Blok {n}, další test {date}',
        predictionNow: 'Odhad dnes',
        predictionHint: 'Odhad z tvého posledního závodu nebo testu a týdenních kilometrů. Tmavší pruh: kam doběhla polovina běžců s podobnými daty. Světlejší: osm z deseti. Není to slib.',
        readinessTitle: 'Připravenost na dnešek'
      }
    },
    en: {
      label: 'Today',
      headline: {
        welcome: 'Welcome to VEYVO.',
        welcomeSub: 'Set your goal and the days you can run. The overview then fills with your runs.',
        planReady: 'Your plan is ready.', planReadySub: 'It starts with what you see below. Every run you log makes it more precise.',
        noRuns: 'No runs here yet.',
        noRunsSub: 'Log your first run by hand or connect Strava. Your goal, plan and charts are calculated from your data.',
        noRunsSubLocal: 'Log your first run by hand or restore a backup from Windows. Your goal, plan and charts are calculated from your data.',
        noRunsSubStore: 'Log your first run by hand or restore a VEYVO backup. Your goal, plan and charts are calculated from your data.',
        loggedToday: 'Today’s run is logged.',
        runToday: 'Run today: {what}.',
        restAdvised: 'Better rest today.',
        recover: 'Time to recover.',
        free: 'Rest day today.',
        next: 'Next run {when}.'
      },
      what: { km: '{km} km easy', minutes: '{min}–{max} min easy' },
      when: { tomorrow: 'tomorrow', dated: '{weekday} {date}' },
      sub: {
        last: 'Last run {date}: {type}, {distance} in {time}.',
        lastBest: 'Last run {date}: {type}, {distance} in {time}, your best time.',
        today: '{type}: {distance} in {time}.',
        todayEffort: '{type}: {distance} in {time}, effort {effort}/10.',
        checkin: 'From today’s check-in: {reasons}. Feel free to shorten or move the run.',
        recover: 'Your last run was all-out. Plan the next one once your body has recovered.'
      },
      reason: { fatigue: 'fatigue {n}/10', soreness: 'muscle soreness {n}/10', both: '{a} and {b}' },
      goal: {
        eyebrow: 'Goal',
        bestFrom: 'best time from {date}',
        best: 'Your best time',
        bestAt: 'Best time over {distance} km',
        target: 'Goal',
        gap: 'to the goal',
        bestPace: 'Pace of your best run',
        neededPace: 'Pace needed',
        faster: '{s} s/km faster',
        improvement: 'Improvement since {date}',
        over: 'in {days}',
        attempts: 'Timed attempts',
        since: 'first {date}',
        reached: 'Goal reached',
        under: '{s} s under the goal',
        exact: 'right on the goal time',
        newGoal: 'Set a new goal',
        edit: 'Edit goal',
        emptyTitle: 'Get a baseline time over {distance} km.',
        fastestPace: 'Fastest pace so far',
        longest: 'Longest run',
        empty5k: 'Run 5 km all-out. The result shows how far you are from your goal and sets your training paces.',
        emptyOther: 'Log a run or race over {distance} km to see how far you are from your goal.',
        emptyQuestions: 'A race or an all-out 5 km test gives you a baseline. Before you run all-out, answer 7 questions about your health.',
        questions: 'Answer the health questions',
        emptyEasyTitle: 'Easy and regular first.',
        emptyEasy: 'Leave the goal time aside for now. Running regularly and easily is enough to start.',
        emptyNow: 'A race or an all-out 5 km test gives you a baseline. Now is not the right moment for it.',
        emptyPlanTest: 'Your plan measures it with an all-out test {when}.',
        emptyPlanTestAny: 'Your plan measures it with its own test.',
        emptyPlanTalk: 'Your plan has its own test {when}. We do not add a second all-out one.',
        emptyPlanConfirm: 'Your plan test is logged. Confirm the result in the plan.',
        fitnessAt: '{distance} km test',
        test5k: 'Run a 5 km test',
        logRun: 'Log a run',
        noTarget: 'no target time'
      },
      next: {
        eyebrow: 'Next run',
        eyebrowToday: 'Today’s run',
        today: 'Today',
        restTitle: 'Recovery',
        restFigure: 'Rest',
        returnTitle: 'Back after a break',
        easy: 'Easy run at {fast}–{slow} /km. Keep it relaxed enough to hold a conversation.',
        easyFeel: 'Easy run at a relaxed pace, by feel.',
        back: 'It has been {days} since your last run. Come back gently: {min}–{max} min by feel, no pace target.',
        rest: 'Your last run was all-out (effort 10/10). Take a rest and plan the next run once your body has recovered.',
        basisFive: 'Paces are based on your {time} 5 km on {date}.',
        basisRun: 'Paces are based on your run on {date} ({pace}).',
        none: 'Your next run is planned from the next run you log.',
        after: 'After your last run',
        effort: 'effort {n}/10',
        toWatch: 'Send to watch',
        log: 'Log result',
        scheduled: 'Scheduled',
        scheduledHint: 'You can log the result on the day of the run.',
        openPlan: 'Open plan',
        targetReps: 'Reps {fast}–{slow} /km',
        targetPace: 'Pace {fast}–{slow} /km',
        targetHr: 'Heart rate up to {bpm} bpm',
        targetFinish: 'Last {km} km {fast}–{slow} /km',
        targetSegments: 'Segments {reps}× {km} km {fast}–{slow} /km',
        warnTitle: 'Consider resting.',
        warn: 'Today’s check-in: {reasons}.'
      },
      week: {
        title: 'This week',
        label: 'Days of this week',
        done: 'done',
        planned: 'planned',
        today: 'Today',
        plan: 'Plan',
        rest: 'Rest day',
        runDay: 'Running day',
        missed: 'Not logged',
        recovery: 'recovery logged',
        ariaDone: '{day}: {text}. Open the run.',
        ariaLog: '{day}: {text}. Log a run.',
        ariaPlan: '{day}: planned {text}. Open the workout.',
        ariaDay: '{day}: {text}.'
      },
      runs: {
        title: 'Recent runs', duplicate: 'logged twice', duplicateTitle: 'The same run is logged twice and counts once.',
        all: 'All runs',
        date: 'Date',
        type: 'Type',
        distance: 'Distance',
        time: 'Time',
        pace: 'Pace',
        effort: 'Effort',
        open: 'Open the run from {date}',
        effortAria: 'effort {n} of 10',
        noEffort: 'effort not logged'
      },
      notes: {
        personalBest5k: 'Personal best',
        firstFiveK: 'First 5 km',
        goal: 'Goal reached',
        checkpoint: 'Under {time}',
        firstOver10k: 'First over 10 km',
        longestRun: 'Longest run',
        distanceMilestone: '{km} km in total',
        firstRun: 'First run'
      },
      volume: { title: 'Weekly volume', unit: 'km', done: 'Done', planned: 'Planned' },
      rec: {
        title: 'Recovery today',
        ask: 'How do you feel today?',
        logged: 'Logged',
        edit: 'Edit',
        add: 'Log recovery',
        outOf: '/10'
      },
      setup: {
        eyebrow: 'First steps',
        title: 'Set up VEYVO',
        titleRuns: 'Log your first run',
        text: 'Three short steps and the overview starts working with your data: a goal, a first run and a daily check-in.',
        start: 'Start setup',
        firstRun: 'Log your first run',
        step1: 'Goal and running days',
        step1Text: 'Which distance, in what time and on which days you can run.',
        step2: 'First run',
        step2Text: 'Log a run by hand or load it from Strava.',
        step2TextLocal: 'Log a run by hand, or restore a backup from Windows in Settings › Data.',
        step2TextStore: 'Log a run by hand, or restore a VEYVO backup in Settings › Data.',
        step3: 'Daily check-in',
        step3Text: 'Sleep, fatigue and muscle soreness. The advice adapts to them.',
        done: 'Done'
      },
      plan: {
        finish: 'How did the race go?', finishText: 'Log your race result. VEYVO adjusts your paces from it and shows how accurate the estimate was.', finishLog: 'Log the race result',
        raceTime: 'Suggested time {time}, pace {pace} /km', approx: 'about',
        weekPhase: 'Week {n} · {phase}',
        key: 'Key session',
        test: 'Test', race: 'Race',
        softened: 'Adjusted to how ready you are today.',
        minutes: '{min} min',
        logAria: 'Log the result: {name}',
        proposal: {
          pace: 'New paces to confirm',
          other: 'Suggested plan change',
          text: 'Your paces change only when you confirm them. See the suggestion in your plan.',
          textOther: 'Your plan suggests a change. Decide in your plan.',
          open: 'Open plan'
        },
        countdown: { weeks: 'race in {weeks}', days: 'race {when}', today: 'race day today', past: 'race is over' },
        block: 'Block {n}',
        blockTest: 'Block {n}, next test {date}',
        predictionNow: 'Predicted today',
        predictionHint: 'Predicted from your latest race or test and your weekly kilometres. The darker band is where half of the runners with similar data finished, the lighter one where eight in ten did. It is not a promise.',
        readinessTitle: 'Readiness for today'
      }
    }
  };
  I18n.register('home', MESSAGES);

  const t = (key, params) => app.t('home.' + key, params);
  const fmt = UI.fmt;

  // ================================================================ pure model helpers

  /** Library session -> run type code for the run dialog prefill. */
  const TEMPLATE_TYPE = Object.freeze({ easy: 'easy', intervals400: 'intervals', intervals1k: 'intervals', threshold: 'tempo', long: 'long', test5k: 'test5k' });
  function runTypeForTemplate(templateId) { return TEMPLATE_TYPE[templateId] || 'run'; }

  const SOURCE_RANK = { planned: 0, plan: 1, today: 2, engine: 3 };
  const PACE_PROPOSALS = Object.freeze(['initial', 'anchorUp', 'anchorDown', 'trendUp']);

  // ---------------------------------------------------------------- 0.6 plan (derived.plan = VeyvoPlanner.materialize)
  /** The materialized plan when it still schedules sessions ('awaitingTest' | 'active'), else null. */
  function activePlan(d) {
    const p = d && d.plan;
    return p && typeof p === 'object' && (p.status === 'active' || p.status === 'awaitingTest') ? p : null;
  }
  /** The plan that still has sessions to show: the active one, or the recovery days after its race. */
  function shownPlan(d) {
    const p = activePlan(d);
    if (p) return p;
    const f = d && d.plan;
    return f && f.status === 'finished' && (f.today || f.next) ? f : null;
  }
  /** The plan Session on a date: weekStrip[i].planSession, plan.today / plan.next, or the materialized weeks. */
  function planSessionOn(d, date) {
    if (!date) return null;
    const strip = (d.weekStrip || []).find(x => x.date === date && x.planSession);
    if (strip) return strip.planSession;
    const p = d.plan;
    if (!p) return null;
    if (p.today && p.today.date === date) return p.today;
    if (p.next && p.next.date === date) return p.next;
    for (const day of planDays(p)) if (day.date === date && day.session) return day.session;
    return null;
  }
  /** Every day of a materialized plan in date order: the pre-week (a first test before planStart) and the weeks. */
  function planDays(p) {
    const out = [];
    for (const w of [p && p.pre].concat((p && p.weeks) || [])) for (const day of (w && w.days) || []) out.push(day);
    return out;
  }
  /** The plan week a date falls in ({ index, phase, kind, ... }) or null. */
  function planWeekOf(d, date) {
    const p = d.plan;
    if (!p || !date) return null;
    const weeks = p.weeks || [];
    for (let i = 0; i < weeks.length; i++) {
      const w = weeks[i];
      if (w.start && date >= w.start && date <= Runs.addDays(w.start, 6)) return Object.assign({ index: i }, w, { index: Number.isInteger(w.index) ? w.index : i });
    }
    return null;
  }
  /** Session display name: the workout's name (built by the planner in the current locale), else planner.session.<type>.name. */
  function sessionName(session) {
    if (!session) return '';
    if (session.workout && session.workout.name) return String(session.workout.name);
    if (session.nameKey && I18n.has(session.nameKey)) return I18n.t(session.nameKey, session.params || {});
    return typeName(session.runType || 'run');
  }
  function planSession(session) {
    if (!session) return null;
    // a race is its own distance, without the warm-up
    const km = session.race && session.race.meters > 0 ? Math.round(session.race.meters / 100) / 10 : Number.isFinite(session.plannedKm) && session.plannedKm > 0 ? session.plannedKm : null;
    return {
      kind: 'plan', source: 'plan', date: session.date, type: Runs.typeCode(session.runType) || 'run', sessionType: session.type,
      key: !!session.key, phase: session.phase || null, session, workout: session.workout || null,
      distanceKm: km, minutes: Number.isFinite(session.plannedMinutes) ? Math.round(session.plannedMinutes) : null,
      softened: !!session.softened, name: sessionName(session)
    };
  }
  /** Pending proposals (derived.proposals minus the declined keys in state.training.dismissed). */
  function pendingProposals(d, state) {
    const list = Array.isArray(d && d.proposals) ? d.proposals : [];
    const dismissed = new Set(((state && state.training && state.training.dismissed) || []).map(x => x && x.key));
    return list.filter(p => p && !dismissed.has(p.key));
  }
  function proposalKind(list) {
    if (!list.length) return null;
    return list.some(p => PACE_PROPOSALS.indexOf(p.kind) >= 0) ? 'pace' : 'other';
  }
  /** Race countdown chip text, or null: 'závod za 19 týdnů' (>= 14 days), 'závod za 3 dny', 'závod je dnes'. */
  function countdown(raceDate, today) {
    if (!Runs.isDateKey(raceDate) || !Runs.isDateKey(today)) return null;
    const days = Runs.daysBetween(today, raceDate);
    if (days < 0) return t('plan.countdown.past');
    if (days === 0) return t('plan.countdown.today');
    if (days >= 14) return t('plan.countdown.weeks', { weeks: fmt.count('common.count.weeks', Math.floor(days / 7)) });
    return t('plan.countdown.days', { when: fmt.relDay(raceDate, today) });
  }
  /** Goal kind and race date from the v3 profile, falling back to the stored plan goal. */
  function goalInfo(d, state) {
    const prof = d.profile || {};
    const stored = state && state.training && state.training.plan && state.training.plan.goal;
    const type = prof.goalType === 'fitness' || (stored && stored.type === 'fitness') ? 'fitness' : 'race';
    const raceDate = type === 'race' ? (Runs.isDateKey(prof.raceDate) ? prof.raceDate : stored && Runs.isDateKey(stored.raceDate) ? stored.raceDate : null) : null;
    return { type, raceDate };
  }
  /**
   * The plan's next test that is still ahead: { date, type } or null. A test day that already has a run, whose session
   * was done on another day, or whose test the plan already counts (done or waiting for confirmation) is skipped.
   * types: the session types that count ('timeTrial' by default).
   */
  function nextPlanTest(d, types) {
    const p = activePlan(d);
    if (!p) return null;
    const want = types || ['timeTrial'];
    const mt = p.test && typeof p.test === 'object' ? p.test : null;
    const counted = mt && (mt.state === 'done' || mt.state === 'needsConfirm') ? mt.sessionId : null;
    // a plan made Tuesday to Saturday has its first test in the pre-week, before planStart
    for (const day of planDays(p)) {
      const s = day.session;
      if (!s || day.date < d.today || want.indexOf(s.type) < 0) continue;
      if (s.doneOn || (day.runIds && day.runIds.length) || day.status === 'done' || (counted && counted === 'plan-' + day.date)) continue;
      return { date: day.date, type: s.type };
    }
    return null;
  }
  /**
   * The goal the hero card shows. A fitness goal is measured by the plan's 5 km time trial: a distance left in the
   * profile from an earlier race goal (10 km, half marathon) must not show up as 'test na 10 km' or as a 10 km best.
   */
  function cardGoal(d, gi) {
    const g = d.goal || {};
    if (!gi || gi.type !== 'fitness') return g;
    const P = root.VeyvoPlanner;
    const m = P && P.PARAMS && P.PARAMS.test && Number(P.PARAMS.test.timeTrialMeters);
    const testKm = m > 0 ? m / 1000 : 5;
    return Number(g.distanceKm) === testKm ? g : Runs.goalProgress({ goalDistanceKm: testKm, targetSeconds: null }, d.runs || []);
  }
  /** Fitness goal: 'Blok 2, další test 12. 1.' (rolling 4-week blocks; the next time trial from the plan that is not done yet). */
  function fitnessLine(d) {
    const p = activePlan(d);
    if (!p) return null;
    const idx = Number.isInteger(p.currentWeek) && p.currentWeek >= 0 ? p.currentWeek : 0;
    const block = Math.floor(idx / 4) + 1;
    const test = nextPlanTest(d);
    return test ? t('plan.blockTest', { n: block, date: fmt.date(test.date, 'dayMonth') }) : t('plan.block', { n: block });
  }

  function engineSession(nr, source, profile, locale) {
    if (!nr) return null;
    if (nr.kind === 'rest') return { kind: 'rest', source, date: null, type: null, workout: null };
    return {
      kind: 'easy', source, date: nr.date || null, type: 'easy',
      distanceKm: nr.returnAfterBreak ? null : nr.distanceKm,
      paceFast: nr.paceFast, paceSlow: nr.paceSlow,
      returnAfterBreak: !!nr.returnAfterBreak, durationMin: nr.durationMin, durationMax: nr.durationMax,
      workout: Workouts.fromNextRun(nr, profile, { locale })
    };
  }
  function plannedSession(p) {
    const params = (p.template && p.template.params) || {};
    return {
      kind: 'planned', source: 'planned', date: p.date, templateId: p.templateId, type: runTypeForTemplate(p.templateId),
      distanceKm: params.reps ? null : (params.distanceKm || null), params, workout: p.workout
    };
  }

  /**
   * focusSession(derived) -> the session the overview is about, or null:
   *  - a planned library session from today on (the runner's explicit plan wins on the same date);
   *  - today's slot of the engine plan: VeyvoTraining evaluated as of yesterday, when it lands on today
   *    and nothing is logged today yet (derived.nextRun always starts tomorrow, see the integrator note);
   *  - derived.nextRun (an easy run, a return after a break, or kind 'rest' after a maximal effort).
   * Adds isToday / canLog (date <= today) / isFuture.
   */
  function focusSession(d) {
    const today = d.today;
    const doneDates = new Set((d.runs || []).map(r => r.date));
    const list = [];
    (d.planned || []).forEach(p => { if (p.workout && p.date >= today && !doneDates.has(p.date)) list.push(plannedSession(p)); });
    // 0.6: an active plan replaces the engine (derived.nextSession.source === 'plan'); a booked library session still wins its date
    const plan = shownPlan(d);
    const health = d.plan && d.plan.health ? d.plan.health.state : null;
    if (health === 'stop') return null; // the plan says stop: nothing is offered, not even a booked session
    const restDay = health === 'ill' || (health === 'pain' && d.plan.health.code === 'painSevere'); // illness, or three days off after a severe pain
    if (restDay) for (let i = list.length - 1; i >= 0; i--) if (list[i].date === today) list.splice(i, 1);
    if (plan) {
      const seen = new Set();
      const add = session => {
        if (!session || !session.date || session.date < today || seen.has(session.date) || doneDates.has(session.date)) return;
        seen.add(session.date);
        list.push(planSession(session));
      };
      add(plan.today);
      add(d.nextSession && d.nextSession.source === 'plan' ? (d.nextSession.session || planSessionOn(d, d.nextSession.date)) : null);
      add(plan.next);
      if (list.length) return pick(list, today);
    }
    if (restDay) return null;
    if (d.latestRun && !doneDates.has(today) && Training && Runs) {
      const asOfYesterday = Training.nextRunAfterRun(d.latestRun, d.profile.days, Runs.addDays(today, -1), d.baselineRun);
      if (asOfYesterday && asOfYesterday.kind !== 'rest' && asOfYesterday.date === today) list.push(engineSession(asOfYesterday, 'today', d.profile, d.locale));
    }
    if (d.nextRun) list.push(engineSession(d.nextRun, 'engine', d.profile, d.locale));
    return pick(list, today);
  }
  function pick(list, today) {
    const sessions = list.filter(Boolean).sort((a, b) => {
      if (a.date !== b.date) return a.date === null ? 1 : b.date === null ? -1 : a.date < b.date ? -1 : 1;
      return SOURCE_RANK[a.source] - SOURCE_RANK[b.source];
    });
    const s = sessions[0] || null;
    if (!s) return null;
    return Object.assign({}, s, { isToday: s.date === today, canLog: !!s.date && s.date <= today, isFuture: !!s.date && s.date > today });
  }

  /** ['únava 8/10', 'bolest svalů 7/10'] for today's check-in when it triggers the rest rule. */
  function recoveryReasons(advice) {
    if (!advice) return [];
    const out = [];
    if ((advice.fatigue || 0) >= 8) out.push(t('reason.fatigue', { n: advice.fatigue }));
    if ((advice.soreness || 0) >= 7) out.push(t('reason.soreness', { n: advice.soreness }));
    return out;
  }
  function joinReasons(list) { return list.length > 1 ? t('reason.both', { a: list[0], b: list[1] }) : (list[0] || ''); }

  function whenPhrase(date, today) {
    const diff = Runs.daysBetween(today, date);
    const wd = Runs.weekdayIndex(date);
    if (diff === 1) return t('when.tomorrow');
    const weekday = I18n.t('common.onWeekday.' + wd);
    if (diff > 1 && diff <= 6) return weekday;
    return t('when.dated', { weekday, date: fmt.date(date, 'dayMonth') });
  }

  function typeName(code) { return I18n.t('common.runType.' + (Runs.typeCode(code) || 'run')); }
  function lower(text) { return String(text).toLocaleLowerCase(I18n.getLocale() === 'cs' ? 'cs-CZ' : 'en-GB'); }

  /** What today's session is, for the headline: '3 km lehce', '25–30 min lehce' or the workout name. */
  function whatPhrase(s) {
    if (s.kind === 'plan') return s.name;
    if (s.kind === 'planned') return s.workout ? s.workout.name : typeName(s.type);
    if (s.returnAfterBreak) return t('what.minutes', { min: s.durationMin || 25, max: s.durationMax || 30 });
    return t('what.km', { km: fmt.km(s.distanceKm, { trim: true }) });
  }

  /**
   * headline(derived, session) -> { main, tail, sub, tone } (all strings already translated).
   * tone: 'welcome' | 'done' | 'run' | 'rest' | 'free'.
   */
  function headline(d, s) {
    const today = d.today;
    if (!d.hasRuns && s && s.kind === 'plan') {
      const when = s.isToday ? t('headline.runToday', { what: whatPhrase(s) }) : t('headline.next', { when: whenPhrase(s.date, today) });
      return { tone: 'run', main: t('headline.planReady'), tail: when, sub: t('headline.planReadySub') };
    }
    if (!d.hasRuns) {
      return d.profile && d.profile.onboarded
        ? { tone: 'welcome', main: t('headline.noRuns'), tail: '', sub: t(app.strava.supported ? 'headline.noRunsSub' : app.build.store ? 'headline.noRunsSubStore' : 'headline.noRunsSubLocal') }
        : { tone: 'welcome', main: t('headline.welcome'), tail: '', sub: t('headline.welcomeSub') };
    }
    const reasons = recoveryReasons(d.recoveryAdvice);
    const todays = d.runs.filter(r => r.date === today);
    const nextTail = s && s.date && s.date > today ? t('headline.next', { when: whenPhrase(s.date, today) }) : '';
    if (todays.length) {
      const r = todays[todays.length - 1];
      const params = { type: typeName(r.type), distance: fmt.kmUnit(r.distance), time: fmt.duration(r.movingSeconds), effort: r.effort };
      return { tone: 'done', main: t('headline.loggedToday'), tail: nextTail, sub: t(r.effort ? 'sub.todayEffort' : 'sub.today', params) };
    }
    const last = d.latestRun;
    const lastSub = last ? t(last.id === d.goal.bestRunId ? 'sub.lastBest' : 'sub.last', {
      date: fmt.date(last.date), type: lower(typeName(last.type)), distance: fmt.kmUnit(last.distance), time: fmt.duration(last.movingSeconds)
    }) : '';
    if (s && s.isToday) {
      if (reasons.length) return { tone: 'rest', main: t('headline.restAdvised'), tail: '', sub: t('sub.checkin', { reasons: joinReasons(reasons) }) };
      return { tone: 'run', main: t('headline.runToday', { what: whatPhrase(s) }), tail: '', sub: lastSub };
    }
    if (s && s.kind === 'rest') return { tone: 'rest', main: t('headline.recover'), tail: '', sub: t('sub.recover') };
    return { tone: 'free', main: t('headline.free'), tail: nextTail, sub: reasons.length ? t('sub.checkin', { reasons: joinReasons(reasons) }) : lastSub };
  }

  /** The big figure of the next-run card: { value, unit } or null. */
  function figure(s) {
    if (!s) return null;
    if (s.kind === 'rest') return { value: t('next.restFigure'), unit: '', word: true };
    if (s.kind === 'plan') {
      const timed = s.sessionType === 'runWalk' || s.sessionType === 'talkTest'; // set by time, the kilometres are only an estimate
      if (Number.isFinite(s.distanceKm) && !(timed && s.minutes > 0)) return { value: fmt.km(s.distanceKm, { trim: true }), unit: I18n.t('common.unit.km'), km: s.distanceKm };
      if (Number.isFinite(s.minutes) && s.minutes > 0) return { value: String(s.minutes), unit: I18n.t('common.unit.min') };
      return null;
    }
    if (s.kind === 'planned') {
      const p = s.params || {};
      if (p.reps && p.distanceM) return { value: p.reps + '×' + p.distanceM, unit: I18n.t('common.unit.m') };
      if (p.reps && p.distanceKm) return { value: p.reps + '×' + fmt.km(p.distanceKm, { trim: true }), unit: I18n.t('common.unit.km') };
      if (p.distanceKm) return { value: fmt.km(p.distanceKm, { trim: true }), unit: I18n.t('common.unit.km'), km: p.distanceKm };
      return null;
    }
    if (s.returnAfterBreak) return { value: (s.durationMin || 25) + '–' + (s.durationMax || 30), unit: I18n.t('common.unit.min') };
    if (Number.isFinite(s.distanceKm)) return { value: fmt.km(s.distanceKm, { trim: true }), unit: I18n.t('common.unit.km'), km: s.distanceKm };
    return null;
  }

  /** Run dialog prefill for "Zapsat výsledek": { type, distance?, planSessionId? } (contract §3.3). */
  function logPrefill(s) {
    if (!s) return null;
    const prefill = { type: s.type || 'run' };
    if (s.kind === 'plan' && s.sessionType === 'timeTrial') prefill.distance = 5; // only the test itself is logged
    else if (Number.isFinite(s.distanceKm)) prefill.distance = s.distanceKm;
    if (s.kind === 'plan' && s.session && s.session.id) prefill.planSessionId = s.session.id;
    return prefill;
  }

  const NOTE_ORDER = ['goal', 'personalBest5k', 'checkpoint', 'firstOver10k', 'longestRun', 'distanceMilestone', 'firstRun'];
  /** Translated derived note tags for a run, most important first: [{ code, text, hot }]. */
  function noteTags(notes) {
    const out = (notes || []).map(n => {
      const p = n.params || {};
      if (n.code === 'checkpoint' && p.isGoal) return { code: 'goal', text: t('notes.goal'), hot: true };
      if (n.code === 'checkpoint') return { code: 'checkpoint', text: t('notes.checkpoint', { time: fmt.duration(p.seconds) }), hot: false };
      if (n.code === 'personalBest5k') return p.previousBest === null || p.previousBest === undefined
        ? { code: 'personalBest5k', text: t('notes.firstFiveK'), hot: false } : { code: 'personalBest5k', text: t('notes.personalBest5k'), hot: true };
      if (n.code === 'distanceMilestone') return { code: n.code, text: t('notes.distanceMilestone', { km: p.km }), hot: false };
      if (MESSAGES.cs.notes[n.code]) return { code: n.code, text: t('notes.' + n.code), hot: false };
      return null;
    }).filter(Boolean);
    return out.sort((a, b) => NOTE_ORDER.indexOf(a.code) - NOTE_ORDER.indexOf(b.code));
  }
  function noteTag(notes) { return noteTags(notes)[0] || null; }

  /** Km still planned this week (sessions from today on with a known distance, days without a run). */
  function weekPlannedKm(d, s) {
    let km = 0;
    const seen = new Set();
    const plan = shownPlan(d);
    (d.weekStrip || []).forEach(day => {
      if (day.status === 'done' || day.date < d.today) return;
      if (plan) {
        // with a plan only plan sessions (and booked library sessions) count, never the engine's run
        const ps = day.plannedWorkout ? null : (day.planSession || planSessionOn(d, day.date));
        if (ps && Number.isFinite(ps.plannedKm)) { km += ps.plannedKm; seen.add(day.date); return; }
        if (!day.plannedWorkout) return;
      }
      if (day.plannedWorkout && day.plannedWorkout.template) {
        const p = day.plannedWorkout.template.params || {};
        if (!p.reps && p.distanceKm) { km += p.distanceKm; seen.add(day.date); }
        return;
      }
      if (day.status === 'planned' && day.planned && Number.isFinite(day.planned.distanceKm) && !day.planned.returnAfterBreak) { km += day.planned.distanceKm; seen.add(day.date); }
    });
    if (s && s.isToday && !seen.has(s.date) && Number.isFinite(s.distanceKm)) km += s.distanceKm;
    return Math.round(km * 100) / 100;
  }

  UI.home = {
    MESSAGES, focusSession, headline, noteTag, noteTags, figure, weekPlannedKm, runTypeForTemplate, recoveryReasons, whenPhrase, paceBasis,
    activePlan, planSessionOn, planWeekOf, planSession, sessionName, pendingProposals, proposalKind, countdown, goalInfo, cardGoal, fitnessLine, nextPlanTest, planTarget, trackingSince, dayTone, logPrefill
  };

  // ================================================================ rendering
  let mounts = [];
  const cloneJson = v => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)));

  function openRun(runId) { app.dialogs.open('run', { mode: 'edit', runId }); }
  function logRun(date, prefill) { app.dialogs.open('run', Object.assign({ mode: 'new', date }, prefill ? { prefill } : {})); }
  function openWorkout(workout, date, templateId) {
    app.dialogs.open('workout', Object.assign({ workout: cloneJson(workout) }, date ? { date } : {}, templateId ? { templateId } : {}));
  }

  // ---------------------------------------------------------------- 1. headline
  function renderHeadline(ctx, hl) {
    const { h } = ctx;
    return h('header', { class: ['home-head', 'reveal', 'home-tone-' + hl.tone], style: { '--i': 0 } },
      h('h2.home-headline', h('span.home-headline-main', hl.main), hl.tail ? h('span.home-headline-tail', ' ' + hl.tail) : null),
      hl.sub ? h('p.home-headline-sub', hl.sub) : null);
  }

  // ---------------------------------------------------------------- 1b. proposals banner (0.6)
  function renderProposals(ctx, index) {
    const { h, icons, derived: d } = ctx;
    const list = pendingProposals(d, ctx.state);
    const kind = proposalKind(list);
    if (!kind) return null;
    return h('section', { class: ['card', 'card-pad', 'home-prop', 'reveal'], style: { '--i': index }, 'aria-live': 'polite', 'aria-labelledby': 'home-prop-h' },
      h('span.home-prop-ic', icons.get(kind === 'pace' ? 'gauge' : 'calendar-check')),
      h('div.home-prop-main',
        h('h2.home-prop-title#home-prop-h', t(kind === 'pace' ? 'plan.proposal.pace' : 'plan.proposal.other')),
        h('p.home-prop-text', t(kind === 'pace' ? 'plan.proposal.text' : 'plan.proposal.textOther'))),
      h('a.btn.btn-primary.home-prop-open', { href: '#plan', 'data-nav': 'plan', 'data-key': 'home-prop-open' }, t('plan.proposal.open'), icons.get('arrow-right', { className: 'ic-end' })));
  }

  /** The race is over and its result is not logged: ask for it. */
  function renderFinish(ctx, index) {
    const { h, icons, derived: d } = ctx;
    const f = d.plan && d.plan.finish;
    if (!f || !f.over || !f.askResult || f.result) return null;
    const log = () => logRun(f.raceDate, { type: 'race', distance: Math.round(f.meters / 100) / 10, planSessionId: 'plan-' + f.raceDate });
    return h('section', { class: ['card', 'card-pad', 'home-prop', 'reveal'], style: { '--i': index }, 'aria-labelledby': 'home-finish-h' },
      h('span.home-prop-ic', icons.get('flag')),
      h('div.home-prop-main', h('h2.home-prop-title#home-finish-h', t('plan.finish')), h('p.home-prop-text', t('plan.finishText'))),
      h('button.btn.btn-primary.home-prop-open', { type: 'button', 'data-key': 'home-finish-log', onClick: log }, t('plan.finishLog')));
  }
  function renderSafety(ctx, index) {
    const notes = UI.planSetup && UI.planSetup.stateNotes ? UI.planSetup.stateNotes() : [];
    notes.forEach(note => { note.classList.add('reveal'); note.style.setProperty('--i', String(index)); });
    return notes;
  }

  // ---------------------------------------------------------------- 2. goal hero
  function renderGoal(ctx, after, index) {
    const { h, icons, charts, motion, derived: d } = ctx;
    // 0.6: race countdown or the fitness block line, and the prediction band (VeyvoFitness)
    const gi = goalInfo(d, ctx.state);
    const g = cardGoal(d, gi);
    const dist = fmt.km(g.distanceKm || d.profile.goalDistanceKm || 5, { trim: true });
    const hasTarget = Number.isFinite(g.target);
    const hasBest = Number.isFinite(g.best);
    // a fitness goal reads 'Kondice · test na 5 km' (it has no target time by design), a race goal '5 km pod 20:00' or '10 km · bez cílového času'
    const fitness = gi.type === 'fitness';
    const goalLabel = fitness ? fmt.goal({ goalType: 'fitness' }) : hasTarget ? fmt.goal(d.profile) : typo(dist + ' km');
    const goalSub = fitness ? t('goal.fitnessAt', { distance: dist }) : hasTarget ? null : t('goal.noTarget');
    const plan = activePlan(d);
    const planChip = gi.type === 'fitness' ? fitnessLine(d) : (gi.raceDate ? countdown(gi.raceDate, d.today) : null);
    const over = !!(d.plan && d.plan.finish && d.plan.finish.over);
    const prediction = !over && gi.type === 'race' && d.prediction && charts.bandModel(d.prediction) ? d.prediction : null;

    const top = h('div.home-goal-top',
      icons.get('flag', { className: 'home-goal-flag' }),
      h('h2.eyebrow', t('goal.eyebrow')),
      h('b.home-goal-label', goalLabel, goalSub ? h('span.faint', ' · ' + typo(goalSub)) : null),
      planChip ? h('span', { class: ['chip', 'chip-sm', 'home-goal-chip', plan ? 'chip-accent' : null] }, planChip) : null,
      h('span.home-goal-end',
        hasBest ? h('span.home-goal-from', t('goal.bestFrom', { date: fmt.date(g.bestDate) })) : null,
        h('button.icon-btn.icon-btn-sm.home-goal-edit', { type: 'button', 'aria-label': t('goal.edit'), title: t('goal.edit'), 'data-key': 'home-goal-edit', onClick: () => app.dialogs.open('settings', { section: 'profile' }) }, icons.get('edit'))));

    const card = h('article', { class: ['card', 'card-pad-lg', 'card-glow', 'home-goal', 'reveal', g.reached && 'is-reached'], style: { '--i': index }, 'aria-labelledby': 'home-goal-h' });
    top.querySelector('h2').id = 'home-goal-h';
    card.append(top);

    const bandBlock = () => {
      if (!prediction) return null;
      const host = h('div.home-band-chart');
      after.push(() => mounts.push(charts.mount(host, o => charts.predictionBand(prediction, Object.assign({ goalSeconds: hasTarget ? g.target : null }, o)))));
      return h('div.home-band', h('p.home-band-hint', t('plan.predictionHint')), host);
    };

    // --- no timed attempt at the goal distance yet, but a prediction from the plan's anchor
    if (!hasBest && prediction) {
      const predEl = h('span.num.home-fig-n', fmt.duration(prediction.seconds));
      const figs = h('div.home-figs',
        h('div.home-fig.home-fig-best', predEl, h('span.home-fig-l', t('plan.predictionNow'))),
        hasTarget ? icons.get('arrow-right', { className: 'home-fig-arrow' }) : null,
        hasTarget ? h('div.home-fig.home-fig-goal', h('span.num.home-fig-n', fmt.duration(g.target)), h('span.home-fig-l', t('goal.target'))) : null);
      card.append(figs, bandBlock());
      return card;
    }

    // --- no timed attempt yet
    if (!hasBest) {
      const figs = h('div.home-figs',
        hasTarget ? h('div.home-fig.home-fig-goal', h('span.num.home-fig-n', fmt.duration(g.target)), h('span.home-fig-l', t('goal.target'))) : null);
      const is5k = Number(g.distanceKm) === 5;
      // an all-out 5 km is offered only when the planner's rules allow it (health answers, level, recent runs, the plan)
      const adv = d.testAdvice || { allowed: true, reasons: [] };
      const has = r => adv.reasons.indexOf(r) >= 0;
      const questions = is5k && has('screening') && !(d.safety && d.safety.doctor) && !has('beginner');
      const easyOnly = has('beginner') || !!(d.safety && d.safety.doctor);
      const canTest = is5k && adv.allowed;
      // the plan has its own test pending: point to it, never "now is not the right moment" next to a test the plan schedules
      const planLed = is5k && !canTest && !questions && !easyOnly && has('planTest');
      const planText = () => {
        const mt = activePlan(d) && d.plan.test;
        if (mt && mt.state === 'needsConfirm') return t('goal.emptyPlanConfirm');
        const nt = nextPlanTest(d, ['timeTrial', 'talkTest']);
        if (!nt) return t('goal.emptyPlanTestAny');
        return t(nt.type === 'timeTrial' ? 'goal.emptyPlanTest' : 'goal.emptyPlanTalk', { when: fmt.relDay(nt.date, d.today) });
      };
      const logBtn = () => h('button.btn.btn-secondary', { type: 'button', 'data-action': 'log-run', 'data-key': 'home-goal-log' }, icons.get('plus'), t('goal.logRun'));
      const planBtn = () => h('a.btn.btn-secondary', { href: '#plan', 'data-nav': 'plan', 'data-key': 'home-goal-plan' }, icons.get('calendar'), t('next.openPlan'));
      const cta = canTest
        ? h('button.btn.btn-primary', { type: 'button', 'data-key': 'home-goal-test', onClick: () => {
          const tpl = (d.library || []).find(x => x.id === 'test5k');
          openWorkout(tpl ? tpl.workout : null, null, 'test5k');
        } }, icons.get('flag'), t('goal.test5k'))
        : questions ? h('button.btn.btn-secondary', { type: 'button', 'data-key': 'home-goal-questions', onClick: () => app.dialogs.open('planSetup', { reason: 'screening' }) }, icons.get('checklist'), t('goal.questions'))
          : easyOnly ? null : planLed ? planBtn() : logBtn();
      const empty = h('div.home-goal-empty',
        h('p.home-goal-empty-title', easyOnly ? t('goal.emptyEasyTitle') : t('goal.emptyTitle', { distance: dist })),
        h('p.home-goal-empty-text', canTest ? t('goal.empty5k') : questions ? t('goal.emptyQuestions') : easyOnly ? t('goal.emptyEasy') : planLed ? planText() : is5k ? t('goal.emptyNow') : t('goal.emptyOther', { distance: dist })),
        cta ? h('div.btn-row', cta) : null);
      card.append(h('div.home-goal-nofig', figs, empty));
      const stats = h('dl.home-gstats');
      if (hasTarget && !easyOnly) stats.append(stat(ctx, t('goal.neededPace'), fmt.pace(g.targetPace), '/km'));
      const fp = d.records && d.records.fastestPace;
      if (fp && Number.isFinite(fp.value)) stats.append(stat(ctx, t('goal.fastestPace'), fmt.pace(fp.value), '/km', fmt.date(fp.date, 'dayMonth')));
      const lr = d.records && d.records.longestRun;
      if (lr && Number.isFinite(lr.value)) stats.append(stat(ctx, t('goal.longest'), fmt.km(lr.value), 'km', fmt.date(lr.date, 'dayMonth')));
      if (stats.children.length === 2) stats.classList.add('home-gstats-2');
      if (stats.children.length === 1) stats.classList.add('home-gstats-1');
      if (stats.children.length) card.append(stats);
      return card;
    }

    // --- best (and target)
    const bestEl = h('span.num.home-fig-n', fmt.duration(g.best));
    const figs = h('div.home-figs',
      h('div.home-fig.home-fig-best', bestEl, h('span.home-fig-l', hasTarget ? t('goal.best') : t('goal.bestAt', { distance: dist }))));
    let gapEl = null;
    if (hasTarget) {
      figs.append(icons.get('arrow-right', { className: 'home-fig-arrow' }),
        h('div.home-fig.home-fig-goal', h('span.num.home-fig-n', fmt.duration(g.target)), h('span.home-fig-l', t('goal.target'))));
      if (g.reached) {
        const under = Math.round(g.target - g.best);
        figs.append(h('div.home-gap.home-gap-reached.pop', { style: { '--i': 6 } },
          h('span.home-gap-head', icons.get('check', { size: 18 }), t('goal.reached')),
          h('span.home-gap-l', under > 0 ? t('goal.under', { s: under }) : t('goal.exact')),
          h('button.btn-link.home-gap-link', { type: 'button', 'data-key': 'home-goal-new', onClick: () => app.dialogs.open('settings', { section: 'profile' }) },
            t('goal.newGoal'), icons.get('chevron-right', { className: 'ic-end' }))));
      } else {
        gapEl = h('span.num.home-gap-n', fmt.seconds(-g.gapSeconds));
        figs.append(h('div.home-gap.pop', { style: { '--i': 6 } }, gapEl, h('span.home-gap-l', t('goal.gap'))));
      }
    }
    card.append(figs);

    const lanesHost = h('div.home-lanes');
    card.append(lanesHost);
    const band = bandBlock();
    if (band) card.append(band);

    // stats row: best pace | needed pace (+ delta) | improvement since previous best (or attempts)
    const stats = h('dl.home-gstats');
    const paceEl = stats.appendChild(stat(ctx, t('goal.bestPace'), fmt.pace(g.bestPace), '/km')).querySelector('.num');
    if (hasTarget && !g.reached) {
      const faster = Math.round(g.pacePerKmGap);
      stats.append(stat(ctx, t('goal.neededPace'), fmt.pace(g.targetPace), '/km', faster > 0 ? t('goal.faster', { s: faster }) : null));
    } else if (hasTarget) {
      stats.append(stat(ctx, t('goal.neededPace'), fmt.pace(g.targetPace), '/km'));
    }
    let improveEl = null;
    if (Number.isFinite(g.previousBest)) {
      const row = stat(ctx, t('goal.improvement', { date: fmt.date(g.previousBestDate, 'dayMonth') }), fmt.seconds(-g.improvementSeconds), null,
        t('goal.over', { days: fmt.count('common.count.days', g.improvementDays) }));
      improveEl = row.querySelector('.num');
      stats.append(row);
    } else {
      stats.append(stat(ctx, t('goal.attempts'), String(g.attempts || 1), null, g.firstAttemptDate ? t('goal.since', { date: fmt.date(g.firstAttemptDate, 'dayMonth') }) : null));
    }
    if (!hasTarget && stats.children.length < 3) stats.classList.add('home-gstats-2');
    card.append(stats);

    after.push(() => {
      mounts.push(charts.mount(lanesHost, o => charts.goalLanes(g, o)));
      const from = Number.isFinite(g.previousBest) ? g.previousBest : g.best + 30;
      motion.countUp(bestEl, g.best, { from, format: v => fmt.duration(Math.round(v)), delay: 140 });
      if (gapEl) motion.countUp(gapEl, g.gapSeconds, { from: from - g.target, format: v => fmt.seconds(-Math.round(v)), delay: 200 });
      if (paceEl && Number.isFinite(g.bestPace)) motion.countUp(paceEl, g.bestPace, { from: from / (g.distanceKm || 5), format: v => fmt.pace(v), delay: 260 });
      if (improveEl) motion.countUp(improveEl, g.improvementSeconds, { from: 0, format: v => fmt.seconds(-Math.round(v)), delay: 300 });
    });
    return card;
  }

  function typo(text) { return fmt.typo(text); }

  /** One goal stat: <div><dt>label</dt><dd><span.num>value</span><unit><note></dd></div> */
  function stat(ctx, label, value, unit, note) {
    const { h } = ctx;
    return h('div.home-gs',
      h('dt', label),
      h('dd', h('span.num', value), unit ? h('span.unit', ' ' + unit) : null, note ? h('span.home-gs-note', note) : null));
  }

  // ---------------------------------------------------------------- 3. next run card
  function renderNext(ctx, s, after, index) {
    const { h, icons, motion, components: C, derived: d } = ctx;
    const today = d.today;
    const card = h('article', { class: ['card', 'card-pad-lg', 'card-raised', 'card-signal', 'home-next', 'reveal', s && s.isToday && 'is-today', d.recoveryAdvice && 'is-warn'], style: { '--i': index }, 'aria-labelledby': 'home-next-h' });
    const eyebrow = h('h2.eyebrow#home-next-h', s && s.isToday ? t('next.eyebrowToday') : t('next.eyebrow'));
    let badge = null;
    if (s && s.date) badge = s.isToday ? h('span.chip.chip-accent', t('next.today')) : h('span.chip', fmt.relDay(s.date, today));
    const isTest = !!(s && s.kind === 'plan' && (s.sessionType === 'timeTrial' || s.sessionType === 'talkTest'));
    const raceOf = s && s.kind === 'plan' && s.session && s.session.race ? s.session.race : null;
    const race = raceOf && d.predictionHidden ? { meters: raceOf.meters, text: I18n.t('plan.prediction.' + (d.safety && d.safety.doctor ? 'doctor' : 'stop')) } : raceOf; // no race time after a "yes"
    const keyChip = s && s.kind === 'plan' && (s.key || isTest) ? h('span.chip.chip-sm.home-next-key', isTest ? t('plan.test') : s.sessionType === 'race' ? t('plan.race') : t('plan.key')) : null;
    card.append(h('div.home-next-top', eyebrow, keyChip, badge));

    const body = h('div.home-next-body');
    card.append(body);

    if (!s) {
      body.append(h('p.home-next-advice', t('next.none')));
      card.append(h('div.home-next-actions', h('a.btn.btn-secondary.btn-lg', { href: '#plan', 'data-nav': 'plan', 'data-key': 'home-next-plan' }, icons.get('calendar'), t('next.openPlan'))));
      return card;
    }

    if (s.date) body.append(h('p.home-next-date', fmt.date(s.date, 'long')));
    if (s.kind === 'plan') {
      const week = planWeekOf(d, s.date);
      if (week && week.phase) body.append(h('p.home-next-phase', t('plan.weekPhase', { n: week.index + 1, phase: ctx.charts.phaseName(week.phase) })));
    }
    let title;
    if (s.kind === 'rest') title = t('next.restTitle');
    else if (s.kind === 'plan') title = s.name;
    else if (s.kind === 'planned') title = s.workout ? s.workout.name : typeName(s.type);
    else if (s.returnAfterBreak) title = t('next.returnTitle');
    else title = typeName('easy');
    body.append(h('h3.home-next-type', title));

    const fig = figure(s);
    let figNum = null;
    if (fig) {
      figNum = h('span.num.home-next-n', fig.value);
      body.append(h('div', { class: ['home-next-fig', fig.word && 'is-word'] }, figNum, fig.unit ? h('span.home-next-unit', fig.unit) : null));
    }

    // advice text (engine cases translated; planned sessions use the workout description)
    let advice = '', basis = '';
    if (s.kind === 'rest') advice = t('next.rest');
    else if (s.kind === 'plan') advice = planPurpose(s);
    else if (s.kind === 'planned') advice = s.workout && s.workout.description ? typo(s.workout.description) : '';
    else if (s.returnAfterBreak) {
      const days = d.latestRun ? Runs.daysBetween(d.latestRun.date, today) : null;
      advice = t('next.back', { days: days !== null ? fmt.count('common.count.days', days) : '', min: s.durationMin || 25, max: s.durationMax || 30 });
    } else if (Number.isFinite(s.paceFast) && Number.isFinite(s.paceSlow)) {
      advice = t('next.easy', { fast: fmt.pace(s.paceFast), slow: fmt.pace(s.paceSlow) });
      basis = paceBasis(d);
    } else advice = t('next.easyFeel');
    if (race && race.text) advice = typo(race.text);
    if (advice) body.append(h('p.home-next-advice', advice));
    const target = race ? '' : planTarget(s);
    if (target) body.append(h('p.home-next-target', { 'data-key': 'home-next-target' }, target));
    if (basis) body.append(h('p.home-next-basis', basis));
    if (s.kind === 'plan' && s.softened) body.append(h('p.home-next-softened', { 'aria-live': 'polite' }, icons.get('info', { size: 15 }), h('span', t('plan.softened'))));

    // 0.6: on a key-session day the readiness check sits on the card (recovery.js, variant 'readiness')
    // (also once readiness softened it: a red day turns the key session into an easy run, the choice stays visible)
    if (s.kind === 'plan' && (s.key || s.softened || isTest || race) && s.isToday && C.has('recoveryCheckin')) {
      let ready = null;
      try { ready = C.create('recoveryCheckin', { date: today, variant: 'readiness', key: 'home-ready', headingLevel: 3 }); } catch (err) { console.error('readiness', err); }
      if (ready && !(ready.classList && ready.classList.contains('empty'))) body.append(h('div.home-next-ready', ready));
    }

    // check-in says rest (fatigue >= 8 or soreness >= 7): the card must not contradict it
    const reasons = race ? [] : recoveryReasons(d.recoveryAdvice);
    if (reasons.length && s.kind !== 'rest') {
      body.append(h('div.home-next-warn', C.create('callout', { kind: 'warn', title: t('next.warnTitle'), text: t('next.warn', { reasons: joinReasons(reasons) }) })));
    }

    // context: after the last run
    if (d.latestRun) {
      const r = d.latestRun;
      const bits = [fmt.date(r.date)];
      if (r.effort) bits.push(t('next.effort', { n: r.effort }));
      else bits.push(fmt.kmUnit(r.distance));
      card.append(h('p.home-next-ctx', h('span', t('next.after')), h('b', bits.join(' · '))));
    }

    // actions
    const actions = h('div.home-next-actions');
    const workout = s.workout;
    const watchBtn = (primary) => h('button', { type: 'button', class: ['btn', 'btn-lg', primary ? 'btn-primary' : 'btn-secondary'], 'data-key': 'home-next-watch',
      onClick: () => openWorkout(workout, s.date, s.templateId) }, icons.get('watch'), t('next.toWatch'));
    if (s.kind === 'rest') {
      actions.append(h('a.btn.btn-secondary.btn-lg', { href: '#plan', 'data-nav': 'plan', 'data-key': 'home-next-plan' }, icons.get('calendar'), t('next.openPlan')));
    } else if (s.canLog) {
      const prefill = logPrefill(s);
      actions.append(h('button', { type: 'button', class: ['btn', 'btn-lg', reasons.length ? 'btn-secondary' : 'btn-primary', 'home-next-log'], 'data-key': 'home-next-log',
        'aria-label': s.kind === 'plan' ? t('plan.logAria', { name: s.name }) : null,
        onClick: () => logRun(s.date, prefill) }, icons.get('check'), t('next.log')));
      if (workout) actions.append(watchBtn(false));
    } else {
      if (workout) actions.append(watchBtn(!reasons.length));
      actions.append(h('span.home-next-status', { title: t('next.scheduledHint') }, icons.get('calendar-check'), h('span', t('next.scheduled')), h('span.sr-only', ' ' + t('next.scheduledHint'))));
    }
    card.append(actions);

    if (figNum && Number.isFinite(fig.km)) {
      const target = fig.km;
      after.push(() => motion.countUp(figNum, target, { from: 0, delay: 220, format: v => (Number.isInteger(target) ? String(Math.round(v)) : fmt.km(v)) }));
    }
    return card;
  }

  /**
   * The target line of a plan session under its purpose: 'Úseky 3:59–4:04 /km' (a paced step inside a repeat),
   * 'Tempo 4:25–4:30 /km', and for easy and long runs the easy pace and the heart-rate cap
   * ('Tempo 5:53–6:18 /km · Tep do 150 tep/min'). The fast part of a long run is never shown as the pace of the
   * whole run: it follows, labelled ('Závěr 3 km 4:43–4:49 /km', 'Úseky 2× 3 km 5:23–5:26 /km'), or is left out
   * when it cannot be named. The same numbers as the planner's description and the watch steps; a test, a race and
   * a run-walk session get none ('' then).
   */
  function planTarget(s) {
    if (!s || s.kind !== 'plan' || !s.workout || !Array.isArray(s.workout.steps)) return '';
    const P = root.VeyvoPlanner;
    const spec = P && P.SESSION_TYPES ? P.SESSION_TYPES[s.sessionType] : null;
    const family = spec ? spec.family : null;
    if (!family || family === 'test' || family === 'race' || s.sessionType === 'runWalk') return '';
    let pace = null, hr = null;
    const visit = (st, rep) => {
      if (!st || st.intensity !== 'active' || !st.target) return;
      if (!pace && st.target.type === 'pace' && st.target.fastSecPerKm > 0 && st.target.slowSecPerKm > 0) {
        const m = st.duration && st.duration.type === 'distance' && st.duration.meters > 0 ? st.duration.meters : null;
        pace = { fast: st.target.fastSecPerKm, slow: st.target.slowSecPerKm, inRepeat: !!rep, reps: rep ? rep.count : null, km: m ? m / 1000 : null };
      }
      if (hr === null && st.target.type === 'hr' && st.target.highBpm > 0) hr = Math.round(st.target.highBpm);
    };
    s.workout.steps.forEach(item => {
      if (item && item.kind === 'repeat' && Array.isArray(item.steps)) item.steps.forEach(x => visit(x, item));
      else visit(item, null);
    });
    const range = x => ({ fast: fmt.pace(x.fast), slow: fmt.pace(x.slow) });
    const easyLike = family === 'easy' || family === 'long';
    if (!easyLike) {
      return pace ? typo(t(pace.inRepeat ? 'next.targetReps' : 'next.targetPace', range(pace))) : '';
    }
    // easy and long runs: the planner's easy zone (as in the description) and the heart-rate cap of the watch steps
    const zones = s.session && s.session.ctx && s.session.ctx.zones;
    const easy = zones && zones.easy && zones.easy.fast > 0 && zones.easy.slow > 0 ? zones.easy : null;
    const bits = [];
    if (easy) bits.push(t('next.targetPace', range(easy)));
    if (hr !== null) bits.push(t('next.targetHr', { bpm: hr }));
    // a paced step in an easy or long run is its fast part (a fast finish, marathon-pace segments)
    if (pace && pace.km) {
      const km = fmt.km(pace.km, { trim: true });
      if (pace.inRepeat && pace.reps > 0) bits.push(t('next.targetSegments', Object.assign({ reps: pace.reps, km }, range(pace))));
      else if (!pace.inRepeat) bits.push(t('next.targetFinish', Object.assign({ km }, range(pace))));
    }
    return bits.length ? typo(bits.join(' · ')) : '';
  }

  /** Purpose sentence of a plan session (planner.session.<type>.purpose), else the workout description. */
  function planPurpose(s) {
    const key = 'planner.session.' + s.sessionType + '.purpose';
    if (s.sessionType && I18n.has(key)) return typo(I18n.t(key, (s.session && s.session.params) || {}));
    return s.workout && s.workout.description ? typo(s.workout.description) : '';
  }

  /** Which run the engine's easy pace comes from (same rule as VeyvoTraining). */
  function paceBasis(d) {
    const last = d.latestRun;
    if (!last) return '';
    const five = r => !!r && Runs.isFiveKAttempt(r);
    const base = Runs.typeCode(last.type) === 'test5k' && five(last) ? last : (five(d.baselineRun) ? d.baselineRun : null);
    if (base) return t('next.basisFive', { date: fmt.date(base.date), time: fmt.duration(base.movingSeconds) });
    return t('next.basisRun', { date: fmt.date(last.date), pace: fmt.paceUnit(last.movingSeconds / last.distance) });
  }

  // ---------------------------------------------------------------- 4. recovery check-in
  function renderRecovery(ctx, index) {
    const { h, components: C } = ctx;
    const wrap = h('section', { class: ['home-rec', 'reveal'], style: { '--i': index }, 'aria-label': t('rec.title') });
    let el = null;
    if (C.has('recoveryCheckin')) {
      try { el = C.create('recoveryCheckin', { date: ctx.today, variant: 'inline', key: 'home-rec' }); } catch (err) { console.error('recoveryCheckin', err); el = null; }
      // the foundation stub returns the shared placeholder (.empty); use the home strip until the real one lands
      if (el && el.classList && el.classList.contains('empty')) el = null;
    }
    if (el) { wrap.classList.add('home-rec-host'); wrap.append(el); return wrap; }
    wrap.classList.add('home-rec-strip');
    wrap.append(recoveryStrip(ctx));
    return wrap;
  }

  /** Fallback strip (concept A): today's sleep / fatigue / soreness + edit; opens the 'recovery' dialog. */
  function recoveryStrip(ctx) {
    const { h, icons, charts, derived: d } = ctx;
    const log = d.recoveryToday;
    const open = () => app.dialogs.open('recovery', { date: d.today });
    const label = h('h2.eyebrow.home-rec-title', t('rec.title'));
    if (!log) {
      return h('div.home-rec-row', label, h('span.home-rec-ask', t('rec.ask')),
        h('div.home-rec-end', h('button.btn.btn-secondary.btn-sm', { type: 'button', 'data-key': 'home-rec-add', onClick: open }, icons.get('plus'), t('rec.add'))));
    }
    const item = (name, valueNode) => h('div.home-rec-item', h('span.home-rec-l', name), valueNode);
    const scaleVal = (n, variant) => [
      charts.meter(n, 10, { label: name10(n) }),
      h('span.num.home-rec-v', { 'aria-hidden': 'true' }, String(n), h('small', t('rec.outOf')))
    ];
    const name10 = n => I18n.t('charts.meter', { value: n, max: 10 });
    const items = [];
    if (Number.isFinite(log.sleepHours)) items.push(item(I18n.t('common.field.sleep'), h('span.num.home-rec-v', fmt.number(log.sleepHours, { maxDecimals: 1 }), h('small', ' ' + I18n.t('common.unit.h')))));
    if (Number.isFinite(log.fatigue)) items.push(item(I18n.t('common.field.fatigue'), h('span.home-rec-scale', scaleVal(log.fatigue))));
    if (Number.isFinite(log.soreness)) items.push(item(I18n.t('common.field.soreness'), h('span.home-rec-scale', scaleVal(log.soreness))));
    return h('div.home-rec-row', label, items,
      h('div.home-rec-end',
        h('span.home-rec-ok', icons.get('check', { size: 15 }), t('rec.logged')),
        h('button.btn.btn-ghost.btn-sm', { type: 'button', 'data-key': 'home-rec-edit', onClick: open }, icons.get('edit'), t('rec.edit'))));
  }

  // ---------------------------------------------------------------- 5. this week lane strip
  function renderWeek(ctx, s, index, after) {
    const { h, icons, derived: d } = ctx;
    const days = d.weekStrip || [];
    const today = d.today;
    const weeklyList = d.weekly || [];
    const weekNow = weeklyList[weeklyList.length - 1];
    const doneKm = weekNow && weekNow.isCurrent ? weekNow.distanceKm : days.reduce((a, day) => a + day.runs.reduce((b, r) => b + (r.distance || 0), 0), 0);
    const planKm = weekPlannedKm(d, s);
    const range = days.length ? fmt.weekRange(days[0].date, days[6].date) : '';

    const head = h('div.sec-head',
      h('h2.sec-title#home-week-h', t('week.title')),
      h('span.sec-sub', range),
      h('div.sec-end.home-week-sum',
        h('span', h('b.num', fmt.km(doneKm)), h('span.unit', ' km'), ' ' + t('week.done')),
        planKm > 0 ? h('span.home-week-dot', { 'aria-hidden': 'true' }, '·') : null,
        planKm > 0 ? h('span', h('b.num', fmt.km(planKm, { trim: true })), h('span.unit', ' km'), ' ' + t('week.planned')) : null));

    const list = h('ol.home-days', { 'aria-label': t('week.label') });
    days.forEach((day, i) => list.append(dayCell(ctx, day, s, i)));
    const section = h('section', { class: ['home-week', 'reveal'], style: { '--i': index }, 'aria-labelledby': 'home-week-h' }, head, list);

    if (ctx.isPhone) {
      after.push(() => {
        const cell = list.querySelector('.is-today') || list.querySelector('.is-plan');
        if (cell && list.scrollWidth > list.clientWidth) list.scrollLeft = Math.max(0, cell.offsetLeft - list.offsetLeft - 16 - (cell.previousElementSibling ? cell.previousElementSibling.offsetWidth * .5 : 0));
      });
    }
    return section;
  }

  /** The earlier of the first logged run and the plan's creation (the same rule as the plan board's weekView). */
  function trackingSince(d, state) {
    const stored = state && state.training && state.training.plan;
    let first = stored && Runs.isDateKey(stored.createdAt) ? stored.createdAt : null;
    (d.runs || []).forEach(r => {
      const key = r && typeof r.date === 'string' ? r.date.slice(0, 10) : '';
      if (Runs.isDateKey(key) && (!first || key < first)) first = key;
    });
    return first || d.today;
  }

  /** A past running day without a run since the app knows the runner; a day before that (trackingSince) is not "Bez záznamu". */
  function isMissedDay(d, day, state) {
    return !!(day && day.isPast && d.hasRuns && day.date >= trackingSince(d, state));
  }
  /** The cell's tone class (is-<tone>) for its status; it agrees with the label, so a day before tracking is not muted as missed. */
  function dayTone(d, day, status, state) {
    if (status === 'available') return isMissedDay(d, day, state) ? 'missed' : 'run';
    return { done: 'done', planned: 'plan', rest: 'rest', today: 'run' }[status] || 'run';
  }

  function dayCell(ctx, day, s, i) {
    const { h, icons, derived: d } = ctx;
    const today = d.today;
    const wd = day.weekday;
    const dayName = I18n.t('common.weekdayShort.' + wd);
    const dayNum = Number(day.date.slice(8, 10)) + (I18n.getLocale() === 'cs' ? '.' : '');
    const longDay = fmt.date(day.date, 'long');
    const isTodaySession = !!(s && s.isToday && s.date === day.date && day.status !== 'done');
    const planned = day.plannedWorkout && day.status !== 'done' ? day.plannedWorkout : null;
    const plan = shownPlan(d);
    const ps = plan && !planned && day.status !== 'done' && day.date >= today ? (day.planSession || planSessionOn(d, day.date)) : null;

    let status = day.status;
    if (status !== 'done' && (planned || isTodaySession || ps) && day.date >= today) status = 'planned';
    // with a plan, a future day without a plan session is a rest day (the engine's run does not apply)
    else if (plan && status !== 'done' && day.date >= today) status = 'rest';
    const cls = ['home-day', 'is-' + dayTone(d, day, status, ctx.state), day.isToday && 'is-today', 'pop'];
    let badge = null, txt = null, aria = '', onClick = null;

    if (status === 'done') {
      const runs = day.runs;
      const km = runs.reduce((a, r) => a + (r.distance || 0), 0);
      const secs = runs.reduce((a, r) => a + (r.movingSeconds || 0), 0);
      const name = runs.length > 1 ? fmt.count('common.count.runs', runs.length) : typeName(runs[0].type);
      badge = h('span.home-day-badge', icons.get('check', { size: 13, strokeWidth: 2.6 }));
      txt = h('span.home-day-txt', h('b', name), h('span.home-day-meta', h('span.num', fmt.km(km)), h('span.unit', ' km'), ' · ', h('span.num', fmt.duration(secs))));
      aria = t('week.ariaDone', { day: longDay, text: name + ', ' + fmt.kmUnit(km) + ', ' + fmt.duration(secs) });
      const last = runs[runs.length - 1];
      onClick = () => openRun(last.id);
    } else if (status === 'planned') {
      const session = planned ? plannedSession(planned) : ps ? planSession(ps) : (isTodaySession ? s : (day.planned ? engineSession(day.planned, 'engine', d.profile, d.locale) : s));
      const name = planned ? (planned.workout ? planned.workout.name : typeName(session.type))
        : session.kind === 'plan' ? session.name
        : (session.returnAfterBreak ? t('next.returnTitle') : typeName('easy'));
      const fig = figure(session);
      badge = h('span.home-day-badge', day.isToday ? t('week.today') : t('week.plan'));
      if (session.kind === 'plan' && session.key) cls.push('is-key');
      txt = h('span.home-day-txt', h('b.truncate', name), fig && !planned && session.kind !== 'plan' ? h('span.home-day-meta', h('span.num', fig.value), h('span.unit', ' ' + fig.unit)) : null);
      aria = t('week.ariaPlan', { day: longDay, text: name });
      const workout = session.workout || null;
      if (workout) onClick = () => openWorkout(workout, day.date, session.templateId);
    } else if (status === 'rest') {
      if (day.isToday) badge = h('span.home-day-badge', t('week.today'));
      const label = plan && day.isRunDay !== false && (d.profile.days || []).indexOf(wd) >= 0 ? t('week.runDay') : t('week.rest');
      txt = h('span.home-day-txt', label, day.isToday && d.recoveryToday ? h('span.home-day-note', t('week.recovery')) : null);
      aria = t('week.ariaDay', { day: longDay, text: label });
    } else {
      const missed = isMissedDay(d, day, ctx.state);
      if (day.isToday) badge = h('span.home-day-badge', t('week.today'));
      const label = missed ? t('week.missed') : t('week.runDay');
      txt = h('span.home-day-txt', label, day.isToday && d.recoveryToday ? h('span.home-day-note', t('week.recovery')) : null);
      if (day.isPast || day.isToday) {
        aria = t('week.ariaLog', { day: longDay, text: label });
        onClick = () => logRun(day.date);
      } else aria = t('week.ariaDay', { day: longDay, text: label });
    }

    const inner = [h('span.home-day-head', h('span.home-day-name', dayName), h('span.num.home-day-num', dayNum)), badge, txt];
    const cell = onClick
      ? h('button.home-day-in', { type: 'button', 'aria-label': aria, 'data-key': 'home-day-' + day.date, onClick }, inner)
      : h('div.home-day-in', { 'aria-label': aria, role: 'group' }, inner);
    return h('li', { class: cls, style: { '--i': 6 + i }, 'aria-current': day.isToday ? 'date' : null }, cell);
  }

  // ---------------------------------------------------------------- 6a. recent runs
  function renderRuns(ctx, index) {
    const { h, icons, charts, derived: d } = ctx;
    const runs = d.runsDesc.filter(r => r.date <= d.today).slice(0, 5);
    const head = h('div.sec-head',
      h('h2.sec-title#home-runs-h', t('runs.title')),
      h('div.sec-end', h('a.btn-link', { href: '#progress', 'data-nav': 'progress', 'data-key': 'home-all-runs' }, t('runs.all'), icons.get('chevron-right', { className: 'ic-end' }))));
    const section = h('section', { class: ['home-runs', 'reveal'], style: { '--i': index }, 'aria-labelledby': 'home-runs-h' }, head);

    const tagFor = r => {
      if (d.duplicates && d.duplicates[r.id]) return h('span.chip.chip-sm.home-tag', { title: t('runs.duplicateTitle') }, t('runs.duplicate'));
      const tag = noteTag(Runs.notesOf(d.notes, r.id));
      if (tag) return h('span', { class: ['chip', 'chip-sm', 'home-tag', tag.hot ? 'chip-accent' : null] }, tag.text);
      return null;
    };
    const effortCell = r => r.effort
      ? h('span.meter-val', charts.meter(r.effort, 10, { label: t('runs.effortAria', { n: r.effort }), animate: true }), h('span.num', { 'aria-hidden': 'true' }, String(r.effort)))
      : h('span.faint', { title: t('runs.noEffort') }, '–');

    if (ctx.isPhone) {
      const list = h('ul.home-runcards');
      runs.forEach((r, i) => {
        list.append(h('li', { class: 'reveal', style: { '--i': index + i + 1 } },
          h('button.home-runcard', { type: 'button', 'data-key': 'home-run-' + r.id, 'aria-label': t('runs.open', { date: fmt.date(r.date, 'long') }), onClick: () => openRun(r.id) },
            h('span.home-runcard-top', h('span.home-runcard-date', fmt.date(r.date)), ctx.components.create('typeTag', { type: r.type }), tagFor(r)),
            h('span.home-runcard-figs',
              h('span.home-runcard-fig', h('span.num', fmt.km(r.distance)), h('span.unit', ' km')),
              h('span.home-runcard-fig', h('span.num', fmt.duration(r.movingSeconds))),
              h('span.home-runcard-fig', h('span.num', fmt.pace(r.movingSeconds / r.distance)), h('span.unit', ' /km')),
              h('span.home-runcard-eff', effortCell(r))),
            icons.get('chevron-right', { className: 'home-runcard-chev' }))));
      });
      section.append(list);
      return section;
    }

    const rows = runs.map((r, i) => h('tr', { class: ['is-clickable', 'reveal'], style: { '--i': index + i + 1 }, onClick: e => { if (!e.target.closest('button')) openRun(r.id); } },
      h('td.dt', h('button.home-run-open', { type: 'button', 'data-key': 'home-run-' + r.id, 'aria-label': t('runs.open', { date: fmt.date(r.date, 'long') }), onClick: () => openRun(r.id) }, fmt.date(r.date))),
      h('td.home-col-type', h('span.home-type', ctx.components.create('typeTag', { type: r.type }), tagFor(r))),
      h('td.r.n', fmt.km(r.distance), h('span.unit', ' km')),
      h('td.r.n', fmt.duration(r.movingSeconds)),
      h('td.r.n.home-col-pace', fmt.pace(r.movingSeconds / r.distance), h('span.unit', ' /km')),
      h('td.r.home-col-eff', effortCell(r))));
    section.append(h('div.table-wrap', h('table.table.home-table',
      h('thead', h('tr',
        h('th', { scope: 'col' }, t('runs.date')), h('th', { scope: 'col' }, t('runs.type')), h('th.r', { scope: 'col' }, t('runs.distance')),
        h('th.r', { scope: 'col' }, t('runs.time')), h('th.r.home-col-pace', { scope: 'col' }, t('runs.pace')), h('th.r.home-col-eff', { scope: 'col' }, t('runs.effort')))),
      h('tbody', rows))));
    return section;
  }

  // ---------------------------------------------------------------- 6b. weekly volume
  function renderVolume(ctx, s, index, after) {
    const { h, charts, derived: d } = ctx;
    const planned = weekPlannedKm(d, s);
    const weeks = (d.weekly || []).slice(-5);
    const legend = h('div.legend.home-vol-legend',
      h('span.legend-item', h('i.dot.dot-easy'), t('volume.done')),
      planned > 0 ? h('span.legend-item', h('i.lg-plan'), t('volume.planned')) : null);
    const host = h('div.home-vol-chart');
    after.push(() => mounts.push(charts.mount(host, o => charts.weeklyVolume(weeks, Object.assign({ planned, height: ctx.isPhone ? 170 : 186 }, o)))));
    return h('section', { class: ['home-vol', 'reveal'], style: { '--i': index }, 'aria-labelledby': 'home-vol-h' },
      h('div.sec-head', h('h2.sec-title#home-vol-h', t('volume.title')), h('span.sec-sub', t('volume.unit')), h('div.sec-end', legend)),
      host);
  }

  // ---------------------------------------------------------------- empty state: one setup card
  function renderSetup(ctx, index) {
    const { h, icons, derived: d } = ctx;
    const onboarded = !!(d.profile && d.profile.onboarded);
    const daysText = (d.profile.days || []).map(x => I18n.t('common.weekdayShort.' + x)).join(', ');
    const step = (n, done, title, text) => h('li', { class: ['home-setup-step', done && 'is-done'] },
      h('span.home-setup-no', done ? icons.get('check', { size: 15, strokeWidth: 2.4 }) : h('span.num', String(n))),
      h('span.home-setup-step-main', h('b', title), h('span', text)),
      done ? h('span.chip.chip-sm.chip-good', t('setup.done')) : null);
    const cta = onboarded
      ? h('button.btn.btn-primary.btn-lg', { type: 'button', 'data-action': 'log-run', 'data-key': 'home-setup-cta' }, icons.get('plus'), t('setup.firstRun'))
      : h('button.btn.btn-primary.btn-lg', { type: 'button', 'data-key': 'home-setup-cta', onClick: () => app.dialogs.open('onboarding', {}) }, icons.get('arrow-right'), t('setup.start'));
    return h('section', { class: ['card', 'card-pad-lg', 'card-glow', 'card-signal', 'home-setup', 'reveal'], style: { '--i': index }, 'aria-labelledby': 'home-setup-h' },
      h('div.home-setup-main',
        h('span.eyebrow', t('setup.eyebrow')),
        h('h2.home-setup-title#home-setup-h', onboarded ? t('setup.titleRuns') : t('setup.title')),
        h('p.home-setup-text', t('setup.text')),
        h('div.btn-row', cta)),
      h('ol.home-setup-steps',
        step(1, onboarded, t('setup.step1'), onboarded ? fmt.goal(d.profile) + (daysText ? ' · ' + daysText : '') : t('setup.step1Text')),
        step(2, false, t('setup.step2'), t(app.strava.supported ? 'setup.step2Text' : app.build.store ? 'setup.step2TextStore' : 'setup.step2TextLocal')),
        step(3, !!d.recoveryToday, t('setup.step3'), t('setup.step3Text'))));
  }

  // ---------------------------------------------------------------- page
  app.pages.register('home', {
    title: 'ui.nav.home',
    render(container, ctx) {
      mounts.forEach(m => { try { m.destroy(); } catch (e) { /* already gone */ } });
      mounts = [];
      const d = ctx.derived;
      const after = [];
      const s = focusSession(d);
      const hl = headline(d, s);
      const page = ctx.h('div', { class: ['home', ctx.isPhone ? 'home-phone' : 'home-desk'] });

      if (!d.hasRuns && s && s.kind === 'plan') {
        // a plan without a logged run yet: its first session, not the "log your first run" card
        ctx.dom.mount(page,
          renderHeadline(ctx, hl),
          renderSafety(ctx, 1),
          renderNext(ctx, s, after, 1),
          renderRecovery(ctx, 2),
          renderWeek(ctx, s, 3, after));
      } else if (!d.hasRuns) {
        page.append(renderHeadline(ctx, hl), renderSetup(ctx, 1), renderWeek(ctx, null, 2, after));
      } else if (ctx.isPhone) {
        ctx.dom.mount(page,
          renderHeadline(ctx, hl),
          renderSafety(ctx, 1),
          renderFinish(ctx, 1),
          renderProposals(ctx, 1),
          renderNext(ctx, s, after, 1),
          renderGoal(ctx, after, 2),
          renderRecovery(ctx, 3),
          renderWeek(ctx, s, 4, after),
          renderRuns(ctx, 5),
          renderVolume(ctx, s, 6, after));
      } else {
        ctx.dom.mount(page,
          renderHeadline(ctx, hl),
          renderSafety(ctx, 1),
          renderFinish(ctx, 1),
          renderProposals(ctx, 1),
          ctx.h('div.home-hero', renderGoal(ctx, after, 1), renderNext(ctx, s, after, 2)),
          renderRecovery(ctx, 3),
          renderWeek(ctx, s, 4, after),
          ctx.h('div.home-lower', renderRuns(ctx, 5), renderVolume(ctx, s, 6, after)));
      }
      ctx.dom.mount(container, page);
      after.forEach(fn => { try { fn(); } catch (err) { console.error('home', err); } });
    },
    onLeave() {
      mounts.forEach(m => { try { m.destroy(); } catch (e) { /* already gone */ } });
      mounts = [];
    }
  });
})(globalThis);
