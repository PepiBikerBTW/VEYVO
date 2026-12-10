# VEYVO 0.6 plan engine contract

This is the **binding contract** for the 0.6.0 plan generator. Every work package (WP-A core maths, WP-B planner, WP-C state and runtime, WP-D1–D3 UI, WP-E docs and end-to-end) codes against it and against the fixture states in [`tests/fixtures/plan-states.js`](../tests/fixtures/plan-states.js). `tests/plan-contract.test.js` makes the stored shapes and the derived-input definitions executable.

- Prediction model: `VeyvoFitness.MODEL_VERSION = 'universal-2026-11-29'` (a port of the reference model `veyvo_predict.js` of the 2026-11-29 backtest).
- Plan rules: `VeyvoPlanner.RULES_VERSION = 1`. Any change to a `PARAMS` value that changes generated plans bumps it.
- State: schema v3 (`localStorage['veyvo-state']`), see [§7](#7-state-schema-v3).
- Product source: the owner's 2026-11 research report on the accuracy of generated plans ("report" below; not part of the repository).

Changing the contract: edit this file, the fixtures and `tests/plan-contract.test.js` in one commit (owned by WP-E). Where this document differs from the implementation spec, this document wins; the differences are listed in [§13](#13-differences-from-the-implementation-spec).

Units everywhere: times in **seconds**, distances in **metres** (`meters`) inside the engine and **km** in stored runs (`Run.distance`), paces in **s/km**, dates as local calendar keys `'YYYY-MM-DD'`. `profile.days` and weekdays use 0 = Monday … 6 = Sunday. Nothing in `VeyvoFitness` or `VeyvoPlanner` reads the clock: `today` is always passed in.

## 1. Modules, globals and load order

| File | Global | Depends on | Notes |
|---|---|---|---|
| `src/core/fitness.js` (new) | `VeyvoFitness` | `VeyvoRuns` | Pure UMD. Returns codes only, never texts. |
| `src/core/planner.js` (new) | `VeyvoPlanner` | `VeyvoFitness`, `VeyvoWorkouts`, `VeyvoRuns`, `VeyvoI18n` | Pure UMD. Registers the i18n namespace `planner` (session names cs/en, with plurals). |
| `src/ui/plan-setup.js` (new) | dialog `planSetup` | app runtime | CSS `styles/pages/plan-setup.css`, class prefix `ps-`. |

Script order in `src/index.html`: `core/workouts.js` → **`core/fitness.js` → `core/planner.js`** → `core/export/fit.js` …, and `ui/settings.js` → **`ui/plan-setup.js`** → `ui/onboarding.js`. The same order goes into `tests/ui-foundation.test.js`, `tests/load-order.test.js` (`ORDER`) and `docs/ui-architecture.md` §1.

Missing dependencies fail loudly at load time instead of later with an undefined global:

- `fitness.js` without `VeyvoRuns` (no global and no `require`) throws `VeyvoFitness needs VeyvoRuns: load src/core/runs-model.js first.`
- `planner.js` without `VeyvoRuns` or `VeyvoWorkouts` throws `VeyvoPlanner needs VeyvoRuns and VeyvoWorkouts: load them first.` `VeyvoFitness` is resolved lazily on first use (so the order inside one bundle does not matter); when it is still missing then, the call throws `VeyvoPlanner needs VeyvoFitness: load src/core/fitness.js first.` `VeyvoI18n` is not checked: without it nothing is registered and every text is its bare key (the cs/en texts stay available as `VeyvoPlanner.MESSAGES`).
- Under Node, both files `require()` their dependencies themselves.

How the existing pieces relate:

- `VeyvoTraining` keeps its API and still produces `derived.nextRun` when **no active plan** exists. With an active plan, `derived.nextSession` comes from the planner; `nextRun` stays for legacy consumers.
- `VeyvoWorkouts.derivePaces` is kept, but it derives rep paces from the goal time, which breaks the rule "the anchor comes from current performance, never from the goal". Once a fitness score is accepted, `derived.paces` is `VeyvoFitness.legacyPaces(zones)` in the same shape, so the library, `zwo.optionsFromPaces`, the workout sheet and nutrition keep working with current-fitness paces.
- `VeyvoWorkouts.validate / flatten / estimate` stay the gate. Every planner session is built with `VeyvoWorkouts.build.*` and must pass `validate` (≤ 50 FIT steps, name ≤ 40 characters, pace 2:30–12:00 /km, HR 60–220).

## 2. `VeyvoFitness` API

```js
VeyvoFitness = {
  MODEL_VERSION: 'universal-2026-11-29',
  COEF: { UP: { k0: 1.087701, bKm: -0.009124, bLvl: 0.012230, m0: 0.046824, mKm: -0.002778 },
          DOWN: { k0: 1.078278, bKm: 0.002114, bLvl: -0.010529, m0: 0.036983, mKm: -0.003738 } }, // = veyvo_predict.js (6 dp, fixture parity)
  STD_METERS: [5000, 8045, 10000, 16090, 21097.5, 42195],    // Vickers dataset distances
  LEVEL_CUTS_S, BANDS, LOW_KM_BANDS,                          // verbatim from veyvo_predict.js, see §2.2
  EXTRAPOLATION_80: { M: { minAbsLn: 1.6, pct: [-8.2, 11.1] } }, // report §4 (80 % only, Decision D1)
  COURSE_ADJ: { hard: { 5000: 0.1129, 10000: 0.0246, 21097.5: 0.0336, 42195: 0.0151 },
                fast: { 5000: -0.0238, 10000: -0.0781, 21097.5: -0.0978, 42195: -0.0410 } },
  VALID: { scoreMin: 27, scoreMax: 61, kmMin: 16, kmMax: 105, marathonMaxSeconds: 17100 },
  ZONE_FRACTION: { easy: [0.65, 0.74], threshold: 0.88, interval: [0.975, 1.0], rep: 1.10 },
  HR_RULES: { z1MaxOfHrmax: 0.75, z1MaxOfLthr: 0.85, z2CapOfHrmax: 0.80, z2CapOfLthr: 0.89, mpCapOfHrmax: 0.88,
              lthrFactor: { 5000: [0.96, 0.99], 10000: [0.95, 1.00], 21097.5: [1.00, 1.04] }, tanaka: [208, 0.7], tanakaSd: 11 },
  ANCHOR: { maxAgeDays: 183, decayDays: 60, near: 0.75, far: 0.25, halfQuality: 0.5 },
  BEGINNER: { fiveKSeconds: 2100, minScore: 27 },
  SIGNALS: { restingHr: { rise: 0.10, minDays: 2, recentDays: 3, baselineDays: 14, baselineMin: 7 },   // §5, readiness
             efficiency: { runs: 3, sd: 2, baselineRuns: 10 } },                                       // §5, readiness

  // --- formulas
  dgScore(seconds, meters) -> number                       // Daniels–Gilbert, named "skóre kondice" (never "VDOT")
  velocityAtVo2(vo2) -> m/min                              // quadratic inverse of VO2 = −4.60 + 0.182258v + 0.000104v²
  paceAtFraction(score, fraction) -> s/km
  dgEquivalentTime(score, meters) -> seconds               // bisection (shadow predictor)
  riegel(seconds, fromM, toM, k = 1.06) -> seconds         // shadow predictor
  courseAdjusted(seconds, meters, course) -> seconds|null  // 'fast'|'normal'|'hard'; 'very' -> null (excluded)
  predictTime(t1, d1, d2, weeklyKm) -> seconds             // exact port
  predictTwo({t,d}, {t,d}, d2, weeklyKm) -> seconds        // 0.75 / 0.25 in log, near = smaller |ln(d2/d)|
  band(predSec, d2, weeklyKm, { fromMeters }) -> { p50:[lo,hi], p80:[lo,hi], pct:[lo80,lo50,hi50,hi80], key:'5K'|'10K'|'HM'|'M' }
  pctOfPace(pace, pct) -> pace × (2 − pct)                 // Canova arithmetic: 102 % of 300 = 294, 90 % = 330

  // --- from the runner's data
  typicalWeeklyKm(runs, today, { declaredKm, excludeWeeks: ['YYYY-MM-DD' Mondays], weeks: 8 })
      -> { km, weeksUsed, source: 'log'|'declared'|null }
  longestRecent(runs, today, days = 30) -> { km, seconds, runId } | null   // runs dated < today
  snapMeters(km) -> STD_METERS value | null                 // 5 km: 4.95–5.2 km, others ±3 %
  anchorCandidates(runs, { today, goalMeters, maxAgeDays = 183 }) -> Candidate[]   // highest weight first
  suggestedCandidates(runs, { today }) -> runId[]           // §3.1 "suggested" runs, newest first
  hrMax(runs, today, { birthYear }) -> { bpm, source: 'observed'|'tanaka', runId?, plusMinus? } | null
  lthr(runs, today) -> { bpm, low, high, source: runId, distanceM } | null
  hrCaps(maxHr, lthr) -> Zones.hr | null                    // numbers or hrMax()/lthr() results; null when both unknown
  zones(score, { weeklyKm, hr, fromMeters = 5000 }) -> Zones
  assess({ runs, profile, training, today }) -> Assessment
  prediction(anchorPair, goalMeters, weeklyKm, { personalBias, today, projectionKm }) -> Prediction | null
  realism(targetSeconds, prediction) -> 'realistic'|'ambitious'|'unrealistic'|null
  restingHrSignal(recoveryLogs, today) -> { level: 'red'|null, baseline, values, n }
  easyEfficiency(runs, today, { hrCap }) -> { recent, baseline, sd, n, elevated, improved }
  personalBias(predictionLog) -> { b, n, applied }         // b = Σr/(n+3), applied when n >= 2
  freezeRecord({ assessment, goal, raceDate, today, rulesVersion }) -> PredictionLogEntry
  legacyPaces(zones, { targetSeconds }) -> derivePaces()-shaped object
  paceBasis({ fitness, runs, intake, index? }) -> { fromMeters, weeklyKm }   // §14 (M12): the fixed basis of an accepted score
  scoreMeters(runIds, runs) -> STD_METERS value | null                        // the race-like run a score came from
  basisKm(runs, date, intake) -> km                                           // typical week as of `date`
  plausibleRace(seconds, meters) -> bool                                      // 2:30–12:00 /km, score 10–85
}
```

`SIGNALS` is an addition to the spec: the resting-HR and easy-run efficiency thresholds live in `VeyvoFitness` (which computes the signals), and `VeyvoPlanner.PARAMS.readiness` refers to them instead of copying them, because `VeyvoFitness` must not depend on `VeyvoPlanner`.

### 2.1 Data shapes

```js
Candidate = { runId, date, meters /* snapped STD */, seconds, adjSeconds, course, quality: 1|0.5, floorOnly: bool,
              ageDays, weight /* exp(-age/60)·exp(-|ln(D/Dgoal)|/ln2)·quality */, score }
Zones = { score, easy: {fast, slow}, marathon, half, tenK, fifteenK, threshold /* max(T, tenK) */, interval: {fast, slow}, rep,
          sub: { 1000: fifteenK, 2000: half, 3000: {fast: half, slow: marathon} },
          hr: { maxHr, lthr, recoveryMax, easyMax, marathonMax } | null }
Prediction = { meters, seconds, p50, p80, pct, key: '5K'|'10K'|'HM'|'M' /* band() key */, lowConfidence, outOfRange,
               flags: [codes], modelVersion, personalBias /* the b applied, 0 when not applied */,
               shadow: { riegel106, danielsGilbert }, projection?: { seconds, p50, p80, weeklyKm } }
Assessment = { status: 'none'|'beginner'|'anchored', accepted: { score, at, source } | null,
               anchor: { primary: Candidate, secondary: Candidate|null } | null, candidateScore,
               weeklyKm: {km, source, weeksUsed}, longest30,
               hr: { max: hrMax() result | null, lthr: lthr() result | null, caps: Zones.hr } | null,  // null when both unknown
               zones: Zones|null /* null also when scoreStale */, paceBasis: { fromMeters, weeklyKm } | null,
               scoreAgeDays: number|null, scoreStale: bool,
               predictions: { 5000, 10000, 21097.5, 42195 }, goal: Prediction|null, realism, flags,
               suggested: runId[] /* suggestedCandidates() */ }
```

`Assessment.hr.max` and `.lthr` keep their sources (`observed` / `tanaka` with `plusMinus`, the LTHR run), which Settings › Plán a zdraví shows; `zones.hr` holds the same values as `caps` (recomputed with `hrCaps`). `zones`, `predictions`, `goal` and `realism` are only filled for `status: 'anchored'` (`predictions` is `{}` otherwise).

`threshold` is `max(T, tenK)` in s/km, so T is never faster than the 10 km pace ("T 5:16 clamped to the 10 km pace 5:17").

### 2.2 Reference constants and formulas (verbatim from `veyvo_predict.js`)

```js
const UP   = { k0: 1.087701, bKm: -0.009124, bLvl:  0.012230, m0: 0.046824, mKm: -0.002778 }; // shorter -> longer
const DOWN = { k0: 1.078278, bKm:  0.002114, bLvl: -0.010529, m0: 0.036983, mKm: -0.003738 }; // longer -> shorter

function dgScore(t, d) {
  const tm = t / 60, v = d / tm;
  const vo2 = -4.60 + 0.182258 * v + 0.000104 * v * v;
  const pct = 0.8 + 0.1894393 * Math.exp(-0.012778 * tm) + 0.2989558 * Math.exp(-0.1932605 * tm);
  return vo2 / pct;
}
// Marathon-fade ramp: 0 up to the half marathon, 1 at the marathon, linear in log distance between.
const fade = d => Math.min(1, Math.max(0, Math.log(d / 21097.5) / Math.LN2));

function predictTime(t1, d1, d2, weeklyKm) {
  const c = d2 >= d1 ? UP : DOWN;
  const L = Math.log(d2 / d1);
  const km = (Math.min(160, Math.max(0, weeklyKm)) - 50) / 10;
  const lvl = (dgScore(t1, d1) - 45) / 5;
  const k = c.k0 + c.bKm * km + c.bLvl * lvl;          // runner-specific Riegel exponent
  const dp = fade(d2) - fade(d1);                       // +1 for X->M, -1 for M->X, 0 otherwise
  return t1 * Math.exp(L * k + dp * (c.m0 + c.mKm * km));
}

// Bands of ACTUAL time relative to the prediction, in %: [lo80, lo50, hi50, hi80], by target distance and
// PREDICTED level (fast / middle / slow).
const STD = { 5000: '5K', 10000: '10K', 21097.5: 'HM', 42195: 'M' };
const LEVEL_CUTS_S = { '5K': [1320, 1620], '10K': [2700, 3300], 'HM': [6000, 7200], 'M': [12600, 15300] };
const BANDS = {
  '5K':  [[-6.0, -3.5, 1.5, 4.0], [-7.5, -3.5, 4.0,  9.5], [-10.5, -5.0, 5.5, 12.5]],
  '10K': [[-4.0, -2.0, 2.5, 5.5], [-7.0, -3.0, 3.5,  8.0], [-11.0, -5.5, 4.0,  9.0]],
  'HM':  [[-5.5, -3.5, 2.0, 5.0], [-6.0, -2.5, 4.0,  8.0], [-10.5, -4.5, 4.5,  9.0]],
  'M':   [[-7.0, -4.0, 2.0, 5.0], [-6.5, -3.5, 4.5,  9.0], [ -9.0, -3.5, 7.0, 13.5]],
};
// Under 32 km/week the spread is much wider; use these where wider than the level band.
const LOW_KM_BANDS = { '5K': [-9.5, -5.0, 5.5, 12.0], '10K': [-9.5, -5.0, 4.5, 9.0],
                       'HM': [-9.5, -4.0, 6.0, 11.0], 'M': [-10.5, -5.5, 9.0, 20.5] };
```

`band(predSec, d2, weeklyKm, { fromMeters })`, in this order:

1. `key` = the `STD` distance nearest to `d2` in log distance. The level cuts are rescaled by `d2 / std` for non-standard distances.
2. Level band: `BANDS[key][predSec < c1 ? 0 : predSec < c2 ? 1 : 2]`.
3. Low volume (`weeklyKm < 32`): widen element-wise with `LOW_KM_BANDS[key]` (min for the lower edges, max for the upper edges).
4. Extrapolation (Decision D1): when `key === 'M'`, `fromMeters` is given and `|ln(d2 / fromMeters)| ≥ 1.6`, widen **only the 80 % edges** with `EXTRAPOLATION_80.M.pct`: `lo80 = min(lo80, −8.2)`, `hi80 = max(hi80, 11.1)`. The 50 % range is untouched.
5. `p50 = [pred·(1 + lo50/100), pred·(1 + hi50/100)]`, `p80` likewise; `pct = [lo80, lo50, hi50, hi80]`.

Check values (reference runner, 5 km 25:00 at 40 km/week → marathon 4:23:13): 50 % 4:14:00–4:41:38, 80 % 3:59:31–4:58:45. The full acceptance list is in the spec, §5 WP-A.

### 2.3 Helpers and options beyond the spec (WP-A)

| Export / option | Behaviour |
|---|---|
| `snapMeters(km)` | The standard distance a run counts as (the §3.1 window), else `null`. Used by candidates, HR and the accepted score's anchor distance. |
| `suggestedCandidates(runs, { today })` | Ids of type `run` with effort ≥ 9, `allOut` unknown (`undefined`/`null`), course not `'very'`, a standard distance, a plausible pace (≥ 2:00 /km), dated before `today` and ≤ 183 days old. Newest first. `assess` returns them as `suggested`. |
| `anchorCandidates` `maxAgeDays` | Default 183. `assess` retries with `Infinity` when nothing is younger (the `anchorOld` fallback); `hrMax` uses 365. |
| `hrCaps(maxHr, lthr)` | `{ maxHr, lthr, recoveryMax, easyMax, marathonMax }`: recovery ≤ min(75 % HRmax, 85 % LTHR), easy ≤ min(80 % HRmax, 89 % LTHR), MP ≤ 88 % HRmax (whole bpm). Either input may be `null`; with only LTHR, `marathonMax` is `null`. |
| `zones` `hr` | `{ maxHr, lthr }` (numbers or `hrMax()` / `lthr()` results) or an `Assessment.hr` (`{ max, lthr, caps }`); the caps are recomputed with `hrCaps`. |
| `zones` `fromMeters` | The distance the score's equivalent time is taken at for the race paces (default 5 km). `assess` passes the accepted entry's run distance. |
| `prediction` | Returns `null` without a usable anchor or goal distance. `anchorPair` is `{ primary, secondary }` candidates or one `{ seconds \| adjSeconds, meters }`. `weeklyKm: null` is computed at 0 km and flagged `lowVolume` + `outOfRange`. `personalBias` is a number or a `personalBias()` result (applied only when `applied`). `projectionKm` adds `projection`; `assess` passes the planned mean of the last 8 stored weeks before the first taper or race week. |
| `easyEfficiency` `improved` | `recent < baseline − 2 SD`: a real response, read by `doseIncrease`. |

## 3. Assessment rules (`assess`)

### 3.1 Candidates and selection

A run is an anchor **candidate** when all of these hold:

- its distance is within ±3 % of a `STD_METERS` distance (the tolerance of `VeyvoRuns.isAttempt`; 5 km uses 4.95–5.2 km). `Candidate.meters` is the snapped standard distance;
- it is dated before `today`, at most `ANCHOR.maxAgeDays` (183) days old, and its `course` is not `'very'`;
- **either** its type is `race` or `test5k`, **or** `run.allOut === true`; a run with `completion: 'stopped'` is never one.

A type `run` with effort ≥ 9 is only a *suggested* candidate: plan setup or the result view asks "Byl to běh naplno a ve formě?" before it counts. `allOut === false` gives `quality: 0.5` and `floorOnly: true`. When both `averageHeartrate` and `maxHeartrate` are known and avg < 0.90 × max, the run is downgraded to floor only.

`weight = exp(−ageDays / 60) · exp(−|ln(D / Dgoal)| / ln 2) · quality`. For goal `fitness` (no goal distance) the distance factor is 1 (Resolution R6). Selection takes the top two by weight; `predictTwo` gives 0.75 to the one nearer the target in log distance. `candidateScore` is the `dgScore` of the highest-weight candidate.

### 3.2 Accepted score and status

- Paces always come from the **last accepted** entry in `training.fitness`. `candidateScore` only creates proposals (planner). Scores are stored rounded to 0.01 (Resolution R5).
- `status: 'beginner'` when `intake.level === 'beginner'`, or the 5 km equivalent is slower than 35:00 (`BEGINNER.fiveKSeconds`), or the score is below 27. Beginners get no time predictions and no pace zones (`zones: null`, `predictions` empty, `goal: null`).
- `status: 'none'` when there is no beginner signal and no accepted score and no candidate; `'anchored'` otherwise.

### 3.3 Flags

- `lowVolume`: typical km < 32.
- `marathonSlow`: marathon prediction slower than 4:15 (15300 s). The reference `band()` lacks this; add it.
- `anchorOld`: the anchor is older than 183 days (fallback only). It never anchors a plan and never makes an `initial` proposal (M7).
- `scoreOld`: the accepted score is older than 183 days. `scoreStale` (older than 183 days when the plan was made or with no plan, or older than 365 days) also sets `zones: null`.
- `anchorFloor`: the anchor is floor-only.
- `outOfRange`: score outside 27–61, typical km outside 16–105, or a marathon prediction slower than 4:45 (`VALID.marathonMaxSeconds`).
- `lowConfidence` is true when any flag is set.

### 3.4 Volume and recent long run

- **`typicalWeeklyKm`**: the mean of the last `weeks` (8) **complete Monday weeks before the week of `today`**. A week counts when its Monday is on or after the Monday of the week of the first logged run (Resolution R1) and it is not in `excludeWeeks` (plan weeks of kind `recovery`, `taper` or `race`). With 4 or more counted weeks: `source: 'log'`. With fewer, the declared `intake.weeklyKm` is used (`source: 'declared'`, or `null` when nothing is declared). `weeksUsed` is always the number of counted log weeks. `km` is not rounded.
- **`longestRecent(runs, today, 30)`**: the longest run dated `today − 30 ≤ date < today`, whatever its `completion` (the logged distance is what was run; Resolution R2).

### 3.5 Heart rate

- **HRmax**: the highest plausible `maxHeartrate` on candidate runs in the last 365 days (`source: 'observed'`). Plausible = 120–220 bpm, within ±20 bpm of Tanaka when the birth year is known, not below the run's average, and not from a floor-only (jogged) run (M9). Otherwise Tanaka `208 − 0.7 × age` from `profile.birthYear` (age = year of `today` − birthYear), shown "±11 tepů" (`plusMinus: 11`). Otherwise `null`, and the plan shows no HR targets.
- **LTHR**: the `averageHeartrate` of the latest 5 km, 10 km or half (never a marathon) all-out candidate × the midpoint of its factor range (5 km 0.975, 10 km 0.975, half 1.02). Labelled "odhad": VEYVO has only whole-run averages.
- `hrCaps` ignores an HRmax outside 120–220 and an LTHR outside 90–210 or above HRmax, so a cap always fits a workout target (60–220 bpm).
- HR is used for easy-run caps and trend signals only, never for interval targets.

## 4. `VeyvoPlanner` API

```js
VeyvoPlanner = {
  RULES_VERSION: 1,
  GOALS: { '5k': 5000, '10k': 10000, half: 21097.5, marathon: 42195, fitness: null },
  SESSION_TYPES,           // frozen table in §6: { runType, key, family: 'easy'|'long'|'quality'|'test'|'race', rpe, allOut? }
  PARAMS,                  // frozen table in §5 (every number cites its source in a comment)
  WALK_TO_RUN,             // frozen §9 table: 9 weeks of [{ uniform: [run, walk, reps], final } | { seq: [['r'|'w', s]…] } | { continuous: s }]
  MESSAGES,                // the `planner` i18n namespace (cs, en), registered at load when VeyvoI18n exists

  goalOf(profile) -> { type: 'race'|'fitness', key, meters, raceDate, targetSeconds, custom /* > 3 % off the standard */ }
  gates({ goal, intake, weeklyKm, longest30, days? }) -> { ok, failed: ['continuous30'|'weekly16'|'weekly30'|'long90'], bridgeWeeks,
                                                    walkToRunWeeks, lowBase }
  planLength({ goal, today, level, weeklyKm, lowBase?, startDate?, days? })
      -> { weeks, min, max, preWeeks, status: 'ok'|'short'|'long'|'rolling', raceDate, startDate, proposed? }
  testWindow(today) -> { from, to, startDate }                                   // §4.1
  generate({ profile, intake, safety, runs, today, assessment, previous?, testDate?, testKind?, singles? })
      -> { ok, plan, warnings: [{ code, params }], errors: [{ code, params }] }   // plan = object to store; §4.1
  weekLayout(days, { runsPerWeek, quality, longDay }) -> [{ weekday, slot: 'long'|'q1'|'q2'|'q3'|'easy'|'recovery'|'rest' }]
  materialize({ plan, assessment, runs, training, profile, recoveryLogs, plannedWorkouts, today, locale })
      -> Materialized | null                                                     // null without stored weeks
  readiness({ recoveryLogs, runs, today, session, assessment }) -> { level: 'green'|'yellow'|'red', reasons: [codes] }
  soften(session, readiness, { choice: 'shorten'|'move' }) -> Session      // never increases load
  classifyRun(run, session, assessment) -> { outcome: 'completed'|'harder'|'easier'|'partial'|'stopped'|'unplanned', signals, loadAU }
  adaptation({ plan, runs, training, today, recoveryLogs?, materialized? }) -> { breakDays, ladder: 'continue'|'repeatWeek'|'restartBase',
                                                    missedStreak, realign, doseIncrease, attendance }
  proposals({ assessment, training, runs, plan, today, recoveryLogs?, materialized? }) -> Proposal[]
  raceDay({ goal, prediction, zones, firstMarathon, locale }) -> RaceDay
  validatePlan(materialized, { runs }) -> { ok, violations: [{ code, date, detail }] }   // used by tests AND as a runtime guard

  // helpers beyond the spec (§4.2)
  buildSession(type, params, ctx, extra) -> Session
  makeCtx(zones, hr, easyPace, locale, extra) -> ctx
  screeningStatus(safety, today) -> { answered, valid, cleared, expired, until? }
  allOutAllowed(safety, today) -> bool
  matchRaceResult(entry, runs, { today }?) -> { runId, seconds, residual, course, allOut } | null
  capsFor(weekKm, floorKm?) -> { T, I, R, HM, MP, sub }                           // km

  // 0.6 review changes (§14)
  intensityLevel(safety, today) -> 'full'|'moderate'|'easy'
  screeningYes(safety) -> [question ids answered yes]
  readinessChoices(session, readiness) -> ['shorten','move'] | ['easy','rest'] | []
  moveTargets({ materialized, date }) -> { date, session, allowed, discouraged, blocked, best }
  testAdvice({ assessment, training, plan, materialized, runs, recoveryLogs, today }) -> { allowed, kind, reasons }
  testDayOptions({ plan, materialized, runs, today }) -> [{ date, reasons }]
  applyProposal({ plan, proposal, option?, date?, today }) -> { ok, plan, error? }
  findTestRun(plan, runs, today) -> { run, kind, problem }
  walkWeeks(days) -> weeks                                                        // 9, or 14 with two running days
}

Session = { id: 'plan-YYYY-MM-DD', date, type /* SESSION_TYPES key */, runType /* RUN_TYPES code for logging */,
            key: bool, phase, nameKey, params, workout /* valid Workout, source 'plan', id = Session.id */,
            plannedKm, plannedMinutes, loadAU /* planned RPE·min */, reasons: [{ code, params }], softened?: {from, level, choice?, to?},
            slot, weekIndex, work: { T, I, R, HM, MP, sub } /* km */, hardMinutes, raceKm, locale, ctx,
            readiness? /* today's verdict, on today's session */, readinessChoices? /* today's session */,
            race? /* race and tuneUp: { meters, targetSeconds, targetPace, text, strategy: RaceDay } */, movedFrom? }
Materialized = { status: 'awaitingTest'|'active'|'finished', weeks: [{ start, index, phase, kind, targetKm, doneKm,
                 plannedKm, plannedLongKm, longKm, tuneUp, ladder, sizeKm, qualityFloorKm /* the week size the T and I caps count at least: 30-40 km */,
                 reasons, days: [{ date, session|null, runIds, status: 'done'|'harder'|'easier'|'partial'|'missed'|'planned'|'today'|'rest',
                                   note?: { code, params }, classification? }] }],
                 pre: { start, days } | null          /* the week before startDate when the first test falls in it (R12) */,
                 postRace: { start, end, firstQualityDate, days } | null,
                 finish: { raceDate, meters, daysSince, result: { runId, seconds }|null, askResult, postRaceUntil, nextPlanFrom, over } | null,
                 progress: { week, of /* null: rolling */, rolling, block, blockWeek }, pacing: 'score'|'effort',
                 walk: { step /* completed, 0-27 */, of: 27, stepBack, graduated, endsBefore } | null,
                 today: Session|null, next: Session|null, currentWeek: index, events: [codes],
                 test: { kind /* effective */, storedKind, sessionId, date|null, runId|null, state: 'pending'|'needsConfirm'|'done'|'givenUp',
                         purpose: 'first'|'retest', postponed, problem } | null,
                 adaptation: { breakDays, ladder, lastRun, ongoing, returnDate, missedStreak, missedFrom, realign },
                 meta: { asOf, goalKey, level, novice, allOut, cadence, raceDate, days, locale, qualityMax, longCaps,
                         easyPace, runsPerWeek, taper, marathonSlow, intensity, tuneDates, habitShare, breaks, continuous, walkEnd, graduated } }
Proposal = { key, kind: 'initial'|'anchorUp'|'anchorDown'|'trendUp'|'retest'|'doseIncrease'|'realign',
             fromScore, toScore, reason: code, params, evidenceRunIds, zonesBefore, zonesAfter, action /* §4.3 */ }
```

Proposal keys are stable per evidence: `initial:<runId>`, `anchor:<runId>` (up and down), `trend:<Monday>`, `retest:<last run before the break>` (reason `longBreak`), `retest:volume:<planId>` (`volumeReady`), `retest:old:<score date>` (`scoreOld`), `retest:givenUp:<planId>` (`testGivenUp`), `graduated:<planId>` (kind `retest`, reason `graduated`: a beginner who finished walk-to-run, cleared, running far enough for a 5 km), `dose:<Monday>`, `realign:<date of the first missed session of the streak>`.

Materialized `events` codes: `awaitingTest`, `testRescheduled`, `repeatWeek`, `restartBase`, `tuneUpDropped`, `retestScheduled`, `realign`, `screeningExpired`, `finished`, `postRace`, and (§14) `testPostponed`, `testGivenUp`, `testUnusable`, `raceResultMissing`, `raceResultLogged`, `raceAtRisk`, `walkStepBack`, `goalInvalid`, `scoreOld`, `moveRefused`. Day `note.code`: `skipped`, `rest`, `moved` (`params.date`), `moveRefused` (`params.date`, `params.reason`), `displaced`, `booked` (`params.templateId`), `testRescheduled` / `testPostponed` (`params.date`).

`validatePlan` violation codes: `workoutInvalid`, `stepLimit`, `nameLength`, `sessionId`, `duplicateDate`, `allOut`, `longCap`, `longCapTime`, `longRecent`, `longShare`, `weekOverTarget` (races and the talk test excluded; a time trial counts, its size has to fit), `qualityCount`, `beginnerTypes`, `walkToRunTypes`, `qualityCap`, `easyShare`, `twoLongest`, `keySpacing`, `postRace`, and (§14) `intensity`, `raceMissing`, `raceWindow`, `raceEve`, `afterTuneUp`, `afterBreak`, `testSize`, `walkSkip`; `invalid` when the input is not a `Materialized`.

`goalOf` maps `profile.goalDistanceKm` to the nearest `GOALS` distance in log distance (a "Vlastní" distance plans for that standard distance and the summary says so).

`materialize` is deterministic:

- Session ids are `plan-<date>`, the pattern of `fromNextRun`, so an intervals.icu `external_id` updates in place.
- At most one plan session per date.
- A library session the runner booked on the same date wins (never over a race).
- The goal race is never displaced, moved, shortened or replaced (M13, C7).
- Everything is computed "as of" `today` from data dated before it, so past weeks reproduce.

Plan status:

- **Runner plan**: `awaitingTest` while the first test is `pending` or `needsConfirm` (§14.3). With a talk test (health questions not cleared, or too little running for 5 km all-out) the logged test run ends it, because there is no score to confirm. A time trial - linked or not, on its day, early or late - creates the `initial` proposal ("Potvrdit tempa a spustit plán"). After two missed test days the plan goes on by feel (`givenUp`, `active`).
- **Beginner plan**: `awaitingTest` until the talk-test run exists (linked, or any run of 15+ minutes from three days before its date on). The talk-test result activates the plan directly; there are no paces to approve (Resolution R7).
- **Race plan**: `finished` from the day after the race, with `finish` (§14.8). **Fitness plan**: never `finished` (rolling, Resolution R9).
- If the test puts a runner into beginner status, plan setup re-opens at its summary with "Doporučujeme plán podle úsilí" and regenerates.

### 4.1 `generate` inputs from plan setup

`generate` takes four optional inputs beyond the spec, all choices plan setup makes:

| Input | Rule |
|---|---|
| `previous` | The stored plan being replaced (`training.plan`). Its `inputs.weeklyHours` is used when the intake has none, and its `inputs.singles` is the last fallback for `singles`, so what Settings edited on the plan's inputs carries over to a new plan. |
| `testDate` | The runner's chosen first-test day. It is used when a first test is due and the date lies inside `testWindow(today)` and not within 10 days before the race; it then skips the running-day and D10 gap search (the runner picked it). Any other non-null value gives the planner's own pick (`findTestDate`) and the warning `testDateIgnored` (`params.date`: the date, or `null` when it was not a date key). When no test is due (an anchor or an accepted score), `testDate` is ignored silently. |
| `testKind` | `'talkTest'` turns a due time trial into a talk test. It never upgrades: a time trial needs cleared screening and enough running (M1), and beginners always get `talkTest`. Any other value is ignored. |
| `singles` | The "singles" switch. Order: an explicit boolean `singles` > `intake.singles` (when the caller puts it on the intake) > `previous.inputs.singles`. It counts only in the `5to8` hours family (`plan.inputs.singles` is `false` otherwise). |

**`testWindow(today) -> { from, to, startDate }`** (throws a `TypeError` for an invalid `today`). `startDate` is the Monday after `today` (plan week 1). `from` is tomorrow (`PARAMS.test.minDaysAhead`, never earlier than 7 days before `startDate`); `to` is the earlier of `today + 14` (`windowDays`) and the Sunday of plan week 1, so the paces are known before the first full week of quality ends. Because week 1 always starts within 7 days, the Sunday is the bound in practice. `findTestDate` picks the first runner day in the window that is not within 2 days after a hard run (D10), else the first runner day with the warning `testGap`. Plan setup offers exactly these days (`VeyvoUI.planSetup.testDays`).

`generate` codes:

- **errors** (`ok: false`, `plan: null`): `noToday`, `noDays`, `raceDatePast`, `raceTooSoon` (`params.weeks`; under 1 week, under 2 for runners), `raceTooFar` (over 60 weeks), **`raceUnsafe`** (§14.2), **`beginnerDays`** (a beginner with one running day).
- **warnings**: the failed gate codes (`continuous30`, `weekly16`, `weekly30`, `long90`; the texts no longer name a number of weeks), **`bridge`** (`params.weeks`, `n`: the bridge weeks really in the plan), `planShort`, `planLong` (`params.weeks`, `n`), **`planExtended`** (no race date: longer than the default so the race is safe), **`longShort`** (`km`, `pct`: longest run under 62 % of the race), **`adjacentDays`**, **`testTooLong`**, **`screeningMissing`**, **`intensityLimited`**, **`scoreOld`**, `raceDateProposed` (no race date: the default length's last Sunday), `customDistance`, `addThirdDay` (D2), `screeningNotCleared`, `effortBased` (a runner the assessment rates as beginner), `testDateIgnored`, `testGap`, `qualityReduced` (the spacing allowed fewer quality days).

### 4.2 Helpers beyond the spec (WP-B)

| Export | Use |
|---|---|
| `buildSession(type, params, ctx, extra)` | Builds one `Session` (the catalogue of §6). `extra`: `{ date, id, phase, slot, weekIndex, reasons, softened }`. An unknown type throws a `TypeError`; a Workout that fails `VeyvoWorkouts.validate` throws an error with `code: 'planner_workout_invalid'` (a planner bug). |
| `makeCtx(zones, hr, easyPace, locale, extra)` | The plain-JSON context every builder reads (zones, HR caps, easy pace, walk pace, locale), kept on `Session.ctx` so `soften` can rebuild a session. |
| `screeningStatus(safety, today)` | §8 validity: `{ answered, valid, cleared, expired, until }` (`until` = `at` + 1 year). A wrong `version` or a missing record is `answered: false`. `cleared` is only true while valid. |
| `allOutAllowed(safety, today)` | `screeningStatus(...).cleared`. |
| `matchRaceResult(entry, runs, { today }?)` | The race result of a frozen prediction: a run with `planSessionId === 'plan-<raceDate>'` at the distance ±3 %, else the type `race` within ±3 days at ±3 % **closest to the race date** (a later day before an earlier one); with `today`, a run before the race date does not count while the race is still ahead. `null` when nothing matches: recompute on every change and clear or replace the stored result. `residual = ln(actual / predicted)`. |
| `capsFor(weekKm, floorKm?)` | The per-session quality caps in km for a week (below 30 km computed as 30, D4; with `floorKm` the T and I caps count that, 30–40 km: the week's `qualityFloorKm`, §5.2 `qualityCap.progress`): `T`, `I`, `R` (§5.2 `qualityCap`) and the race-pace caps `HM`, `MP`, `sub`. |

### 4.3 Proposal actions (`Proposal.action`)

Every proposal carries what accepting it does. Nothing opens plan setup any more.

| `action.type` | Kinds | Fields | Accepting |
|---|---|---|---|
| `acceptFitness` | `initial`, `anchorUp`, `anchorDown`, `trendUp` | `score`, `runIds`, `fromMeters`, `weeklyKm` | `VeyvoStore.acceptFitness` with these values. **Store `fromMeters` and `weeklyKm` on the fitness entry** (§14.6); `zonesAfter` is computed with them, so the preview equals the result |
| `scheduleTest` | `retest` (also reason `graduated`) | `kind`, `date` (suggested), `options: [{ date, reasons }]` (`keySpacing`: the hard session next to it becomes easy) | let the runner pick a day, then `applyProposal({ plan, proposal, date, today })` |
| `realign` | `realign` | `plan`, `summary: { weeks: [{ start, fromKm, toKm, fromLongKm, toLongKm }], weeksChanged, fromPeakKm, toPeakKm }` | show the summary (`planner.proposal.realignResult` with `from` / `to` from `params`), then `applyProposal` |
| `chooseDose` | `doseIncrease` | `options: [{ id: 'addRun', day, days, plan }, { id: 'addVolume', plan }]` | let the runner choose (`planner.proposal.addRun` / `.addVolume`), then `applyProposal({ plan, proposal, option, today })`; with `addRun` also set `profile.days` to the option's `days` |

`applyProposal` is pure and returns `{ ok: true, plan }`: the **same stored plan changed in place** (same `id`, `createdAt`, `startDate`, past weeks), to be saved through `VeyvoStore.normalizePlan` as `training.plan` in one `app.update` with Undo. Errors: `proposalInvalid`, `paceProposal` (use `acceptFitness`), `dateInvalid`, `optionInvalid`. Declining stays `declineProposal(key)`; a declined `retest:<last run>` also removes the automatic re-test.

## 5. Rule parameters (`PARAMS`)

**Evidence labels.** `measured`: fitted or checked in the 2026-11-29 backtest on the Vickers & Vertosick 2016 data. `documented`: a coaching or physiology source as quoted in the report (often through a synthesis or reader notes). `convention`: common practice across published plans. `inference`: chosen by the spec authors, not directly sourced. `owner`: owner decision of 2026-11-29 (§11).

**Status.** **verify** = *default, verify against primary source* before it is presented as sourced (spec §7 open questions and §8 source checks). The values are binding for 0.6.0 code; verifying may change a value in a later `RULES_VERSION`.

Report sections (§n) refer to that research report; "Plans report" is the owner's plan-generation report (neither is part of the repository).

### 5.1 `VeyvoFitness` constants

| Constant | Value | Source | Evidence | Status |
|---|---|---|---|---|
| `COEF` | §2 | backtest `veyvo_predict.js` | measured | |
| `LEVEL_CUTS_S`, `BANDS`, `LOW_KM_BANDS` | §2.2 | backtest out-of-fold residuals | measured | |
| `EXTRAPOLATION_80` | M, `|ln| ≥ 1.6`, −8.2 / +11.1 %, 80 % only | report §4 | measured | (D1) |
| `COURSE_ADJ` 5k–half | §2 | Vickers dataset | measured | |
| `COURSE_ADJ` marathon (+0.0151 / −0.0410) | §2 | back-solved from the data | measured | **verify** (Vickers Additional file 1) |
| `VALID` | score 27–61, km 16–105, M ≤ 4:45 | backtest data range | measured | |
| `ZONE_FRACTION` | E 65–74 %, T 88 %, I 97.5–100 %, R 110 % | Daniels via report | documented | **verify** (Daniels' Running Formula) |
| `HR_RULES` z1/z2/MP caps, `lthrFactor` | §2 | Friel LTHR zones via report | documented | **verify** |
| `HR_RULES.tanaka`, `tanakaSd` | 208 − 0.7·age, ±11 | Tanaka 2001 | documented | **verify** |
| `ANCHOR.maxAgeDays` | 183 | report §1 (≤ 6 months) | convention | |
| `ANCHOR.decayDays` | 60 | spec §1.2 | inference | **verify** |
| `ANCHOR.near / far` | 0.75 / 0.25 | `predictTwo` reference behaviour | measured | |
| `ANCHOR.halfQuality` | 0.5 (`allOut: false`) | spec §1.2 | inference | **verify** |
| `BEGINNER` | 5 km > 35:00 or score < 27 | `VALID.scoreMin`; report | inference | **verify** |
| `SIGNALS.restingHr` | +10 % over the baseline on ≥ 2 of the last 3 days; baseline = mean of the 14 days before them, ≥ 7 values | Vigil (+10 % over 2–3 days), report §10 | inference | **verify** (§7 Q6) |
| `SIGNALS.efficiency` | HR/speed on the last 3 easy runs > baseline (previous 10 easy runs) + 2 SD → yellow | report §10 | inference | **verify** (§7 Q6) |
| Canova arithmetic `pctOfPace` | `pace × (2 − pct)` | Canova via Davis | documented | **verify** |

### 5.2 `VeyvoPlanner.PARAMS`

| Key | Value | Source | Evidence | Status |
|---|---|---|---|---|
| `planWeeks` | 5k 8–12 (default 10); 10k 8–12 (default 10); half 12–16 (default 14), low base 16–22 (default 19); marathon 16–20 (default 18), low base 24–26 (default 25). Low base = a volume gate failed; low-base ranges include the bridge weeks. | report §6 | convention | half/marathon defaults: range midpoints (D12) |
| `phaseSplit` | base : build : specific = 1 : 2 : 2 after taper weeks are removed; base ≥ 2 weeks | report §6 (Zlín 4/8/8) | inference | **verify** (D3) |
| `taper` | 5k: race week at 0.60 (−40 %, from −30 to −50 %); 10k: race week at 0.60 (from 0.5–0.7) plus 3–4× 1 km 4–5 days before; half: 0.75 then 0.55; marathon: 0.75 / 0.55 / 0.40 of peak. Factors apply to training volume excluding race sessions (R3). Intensity and frequency kept. | report §6, Bosquet −41 to −60 % | documented | **verify** (Bosquet; §7 Q6 midpoints) |
| `longRun.capMinutes` | 5k 75 (from 60–90); 10k 105 (from 90–120) | report §6 | convention | **verify** (Hansons, Higdon, McMillan); midpoints (D12) |
| `longRun.half` | min(23 km, 135 min); novice min(19 km, 135 min). Novice = level beginner or a failed volume gate (R4). | report §6 | convention | **verify** |
| `longRun.marathon` | min(32 km, 180 min; optional 210 min); time-based when the marathon prediction is slower than 4:15 | report §6 | convention | **verify** |
| `longRun.recentFactor` | ≤ 1.10 × the longest run in the last 30 days (`longestRecent`) — hard. With nothing run in 30 days: at most `noHistoryKm` 3 km, or after a break `longFactor` × the longest run before it. In a walk-to-run plan only the longest *continuous* part of a run-walk counts. The skeleton adds at most 1 km a week (half and marathon 1.5 km). While the log is too short (`weeklyKm.source === 'declared'`), the longest run declared in plan setup (`intake.longestKm`, not older than 30 days) counts when it is longer: it becomes `plan.inputs.longestKm` and acts as a run on the day before the plan (`meta.declaredLongest`), so for 30 days | Frandsen 2025 (10–30 % band) | documented | **verify** |
| `longShare` | Runs/week ≥ 4: ≤ 30 % of the week (build phase of half and marathon 35 %; specific phase 5k 35 %, 10k 40 %, half 45 %, marathon 50 %; marathon ≤ 40 % in the last 12 weeks when weekly ≥ 30 km), or the share the runner already ran before the plan up to 40 % (`habitMax`). 3 runs 55 %, 2 runs 65 %, 1 run 100 % (`byRuns`, M10). A long run at `longRun.minKm` is allowed in a tiny week. | Plans report (Higdon conflict) | convention | |
| `weeklyGrowth` | target ≤ 1.10 × the last comparable week's actual (at least +0.5 km); novices also ≤ 1.30 × the actual of two weeks ago (soft). Comparable weeks (R16): a week before the plan counts at least `plan.inputs.weeklyKm`; a recovery, taper, tune-up or race week run to ≥ 85 % (`completedShare`) is left out, an unfinished one counts like the same share of the last full week. **Light week** (under 65 % of what was asked, `lightShare`; a zero week too): the next target is 0.75 × the best of the last 6 comparable weeks really run (`lightFloor`; 0.9.1, was the level, so held weeks after a step back no longer cut the next step back again), and that week is regained at up to 1.20 a week (`lightRebuild`). **Held week** (65 % and more, but less than 1.10 × would allow): the target stays, never above 1.50 × the level (`holdMax`). The stored skeleton grows 5 % of the starting volume per build week (`skeletonStep`) up to 1.35 × (`peakFactor`), never over what the running days hold (70 min easy runs + the long run; at `effortPace.capacity` when nothing shows the pace). A target the sessions cannot fill to 92 % is lowered to their sum (`fitsDays`). Taper and race weeks: factor × the best of the last 6 weeks really run, ≤ 1.10 × the best of the last 3 (M4). One reason per week (M15) | report §8, Frandsen; skeleton Pfitzinger; light / held week: review | documented / inference | **verify** |
| `recoveryWeek` | every 3rd week for beginners or after an injury in the last year (`intake.injury`), otherwise every 4th; 0.75 × the previous build week (from −20 to −30 %); intensity kept. Age is ignored (D8). Not inserted during `walkToRun` (R8). | report §8 | inference | **verify** (§7 Q6, Q8) |
| `qualityCap` | T ≤ 10 % of the week; I ≤ min(10 km, 8 %); R ≤ min(8 km, 5 %) — hard. Weeks below 30 km are computed as 30 km (D4). `progress` (coaching review): in a build week of the build and specific phases of a plan with paces from a score (no break ladder, no beginner) a small week counts as 30 km + 2.5 km per earlier build week of those two phases, up to 40 km, for the T and I caps (R and the race-pace caps keep 30 km) (`qualityFloorKm`; validatePlan checks with it), so I work grows from 2.4 to 3.2 km and T from 3 to 4 km over the plan. The main set fills its cap with the most work from the rep lengths up to the one of the progression (intervals 800 / 1000 m, cruise 1 / 1.5 / 2 km; 400 m reps only when no 800 m set of 3 fits), and the progression counts the build weeks of the build and specific phases together (the specific phase does not start again at its first step). Tempo minutes are whole minutes up to the cap (were 5 min steps: a 3 km cap gave 10 min). Race-pace and singles work runs below T, so the T cap does not apply to it; it has its own caps: HM ≤ 20 %, MP ≤ 25 %, sub-threshold ≤ 20 % (`capsFor`) | Daniels via report §8; HM/MP/sub: inference | documented / inference | **verify** (Daniels; D4 interim) |
| `easyShareMin` | ≥ 75 % of planned week minutes — hard | report §8, Haugen | documented | **verify** |
| `spacing` | key sessions ≥ 48 h apart (hard); in the specific phase 72 h preferred where the days allow (soft, R10); the 2 longest runs ≥ 60 h apart (hard) | report §8, Pfitzinger 60–72 h | documented | **verify** |
| `qualityByDays` | 1 day: 0 (the run is the long run); 2 days: 1 quality + long run, quality every week, plus a suggestion to add a third day (D2); 3 days: 1 quality + long + easy; 4–7 days: 2 quality; maximum 3; beginners 0 | report §6 | convention / owner | (D2) |
| `hoursFamily` | `lt5` (< 5 h): ≤ 2 quality; `5to8` (5–8.5 h): optional "singles" = 2 sub-threshold sessions at 4 days, 3 at ≥ 5 days (counted as quality, max 3); `gt8` (> 8.5 h): adds a medium-long run (105 min, from 90–120, ≥ 60 h before the long run) and long runs with marathon pace | report §6, Pfitzinger, sirpoc84 | documented | **verify** |
| `tuneUp` | 10k → 5 km 4 weeks before (from 3–5); half → 10 km 5 weeks before (from 4–6); marathon → half 6 weeks before (from 4–8); 5k: none. Limits (`tuneUpLimits`, M8): the session ≤ 1.20 × the longest run of 30 days (else 10 km, 5 km, or none); easy running for 5 / 6 / 10 days after a 5 km / 10 km / half | report §6, §11 | convention / inference | midpoints (D12) |
| `readiness` | ill or pain → red; pain ≥ 4, of unknown level, or a run stopped with pain, on a run of the last 3 days → red (`runPain`); milder pain there → yellow (`runPainMild`); illness or pain in a check-in of the last 3 days → yellow (`recentIll`, `recentPain`); recovery (1–5) ≤ 2 → yellow; resting-HR signal (`SIGNALS.restingHr`) → red; easy-efficiency signal (`SIGNALS.efficiency`) → yellow; fatigue ≥ 8 or soreness ≥ 7 → red. Yellow shortens the main set to ⌈2/3 × reps⌉ (or 2/3 of its duration/distance; a fast-finish long run keeps only its easy part) or moves it a day; red gives an easy run or rest. **Tests**: red (time trial: also yellow) postpones them. **Tune-up**: dropped on red or any recent illness / pain. **Goal race**: never changed, red adds the reason `raceRed`. Hard sessions on the 3 days after a red pain run become easy | report §8, §10, Nuuttila 2022 | inference | **verify** (D6) |
| `breakLadder` | 0–7 days: continue. 8–14: return at 0.75 × the pre-break level (mean of the best 3 of the 4 weeks before), no quality for 3 days, ≤ 1 quality for 7, no all-out for 10. 15–28: 0.60, 7 / 14 / 10 days, no tune-up for 28, re-test from day 10. 29–56: 0.40, 14 / 28 / 21, tune-up 42, re-test 21. Longer: 0.30, 21 / 35 / 35, tune-up 56, re-test 35. Long run: 0.75 / 0.50 / 0.35 / 0.25 × the longest before the break (from 15 days on at most 75 / 60 / 45 min), then 1.10 × what was run since. Rebuild ≤ 1.20 a week (1.15 after 56+ days) for 4 weeks, then 1.10, until 0.90 of the pre-break level. A return in mid-week gets a first full week at the same level. The state is derived from the runs for every week, so it holds on every later day (M3). Walk-to-run: one NHS week back per started 7 days over the first 7 | report §9, Stryd, Daniels' return tables | inference | **verify** (D9) |
| `trendUp` | earliest 4 weeks after the last accepted change; score held ≥ 3 weeks; 5 consecutive quality sessions with `completion: 'full'`, `feel: 'easier'`, effort ≤ 7; at most +1 point; not offered again for 4 weeks | report §9, Daniels VDOT O2 | documented | **verify** (D6) |
| `doseIncrease` | ≥ 6 weeks, ≥ 80 % attendance, efficiency change < 2 × personal noise (SD), no pain and no yellow/red readiness at the last check → offer +1 run per week or +10 % volume | report §9, Montero & Lundby | documented | **verify** (D6) |
| `missed` | never make up; a streak of ≥ 4 missed sessions ("more than 3") → offer realignment | report §9 | convention | |
| `warmup` | every quality session: "Rozklus 10 min · běžecká cvičení · 4 rovinky"; cool-down "Výklus 10 min" (from 5–10). The minutes in the session text are read from the built steps, so an extended warm-up or cool-down (`p.ext` / `p.extCd`) or the compact one says its own minutes ("Rozklus 12 min …", "Výklus 5 min") | report §7 | convention | (D12) |
| `fitness` | rolling 4-week blocks (3 build + 1 recovery) in base/build content; 3 blocks stored at generation; `timeTrial` re-test every 6 weeks (from 4–6), derived from the last fitness entry; predictions for 5 km and 10 km only | spec §1.6 | convention | (D12) |
| `test` | first test on the first available day ≥ 1 day ahead within 14 days and no later than the Sunday of plan week 1 (`testWindow`, §4.1), never within 2 days after a key session or a run with effort ≥ 8 (D10; without such a day the first runner day, warning `testGap`); a runner's own `testDate` inside the window wins; `timeTrial` = 5 km all-out, `talkTest` = 1200 s conversational. A missed first test is re-booked twice (`testRescheduled`), then the plan goes on by feel. Never within 10 days before the race or a tune-up (re-tests 14, 10 after a race), in the first days after a break, or after pain. Size (M1): 5 km ≤ the longest recent run, the whole session ≤ 1.30 × it and ≤ 60 % of the week (a 10 + 5 min warm-up / cool-down variant `params.short` when the full one is too long), else a talk test | spec §1.6 | inference | (D10) |
| `paceWidth` | single-value targets (T, R, 15K, HM pace on 2 km): 100–102 % (`pctOfPace(p, 1.02)` … `p`); intervals 97.5–100 %; easy 65–74 %; MP 100–101 % | Canova via Davis | inference | **verify** (D11) |
| `postRace` | easy running only, first quality session ≥ 10 days after the goal race | spec §5 S10 | convention | **verify** |
| `screening` | §8: 7 questions, any "yes" → no all-out session and the doctor note; valid 12 months. `easyOnly`: heart, chestPain, faintDizzy, doctorLimit, pregnancy, recentIllness → easy running only; any other "yes", or no valid answers → no I / R / hills / fartlek / 10 km-pace / hill sprints / strides (`moderateTypes` stay) | owner; review M6 | owner / inference | (D7) |
| `walkToRun` | NHS Couch to 5K, §9 | NHS | documented | transcribed 2026-11-29, re-check before release |
| `strain` (0.9, owner) | How hard a run really was (`runStrain`): against the planned session's RPE (else the run type's: run 4, easy 3, long 4, tempo 7, intervals 8), effort ≥ +4, effort ≥ 9 on an easy or long run, or the average heart rate > 12 bpm over the easy cap → `veryHard`; effort ≥ +3, > 5 bpm over the cap, "harder", stopped or pain → `hard`; effort ≤ −1 or "easier" → `light`; effort ≤ +1 or heart rate at the cap or under it → `easy`; races and tests (RPE ≥ 9) say nothing. The week before a build week: at least half of its rated runs hard → `effortHold` (no growth over the last target); two very hard runs, or one with half of them hard → `effortEase` (0.90 × the last target); all of what was asked, run light, or run easy and more than asked → `effortLift` up to the growth cap (1.10 × what was really run), never over 2 × the stored volume; unrated runs over what was asked → the volume follows what was run. The lift carries on to the next weeks (recovery and taper weeks scale with it, the long run too, still ≤ 1.10 × the recent longest). A very hard run in the last 2 days makes readiness yellow (`hardRun`): the next key session or long run is shortened. | owner; RPE monitoring (Foster), heart-rate drift | inference | **verify** |
| `fromRuns` (0.9, owner) | While the log is shorter than 4 weeks (declared source), a runner's weekly km is at least the km of the last 7 days and the longest easy run of 14 days (effort ≤ 6, not hard by `strain`) × (1 + 0.6 × the other running days, up to 5 days); warning `fromRuns`, `inputs.weeklySource: 'runs'`. No longest run (nothing logged in 30 days, nothing declared) but km a week: the longest run is estimated at 0.35 × the week (0.5 with 1–2 days, ≥ 2 km), `inputs.longestSource: 'estimate'`, and counts like a declared one. | owner | inference | **verify** |
| `rebase` (0.9.1, owner) | `rebaseFromRuns(plan, input)`: a runner's plan made from fewer km than the runs logged after it show. The new level is generate's `fromRuns` for a plan made today (a run of today counts, for the weekly km and for the longest run). It is measured against what the plan already asks, by the same yardstick: the km of its own sessions of the last 7 days, its longest easy, long or test session of 14 days × the running days, and the targets of this week and the next; a lift needs ≥ 1.15 × that + 1 km, at least 3 weeks before the race. The coming weeks (start after today) keep phase and kind (the recovery rhythm goes on); their km and long run scale by new level ÷ the first coming build week (≤ 6×; long run ≤ half its week). `inputs.weeklyKm`, `weeklySource: 'runs'` and a longer logged `longestKm` follow. `rebasedFrom` keeps the replaced weeks and inputs and the runs of the 14 days that are not plan sessions: when one of them is deleted, made shorter than 90 % or harder than effort 6 within 14 days of the lift, the plan goes back (`revert`) and is lifted again from what is left, measured against the restored plan only (when what is left shows the same level or more only because the lifted plan was followed, the lifted plan stays and the off-plan runs it now rests on are watched in `rebasedFrom.watch` - deleting them reverts it, but they do not count on the next lift's yardstick; more than that is a plain lift of it; a re-lift the runner undid is not offered again while its dismissal lasts); after 14 days the lift is settled (the later runs carry the level) and nothing goes back. 0.9.2: runs the plan already took into account count on its side of the yardstick (those the last lift came from, and, once the plan has started, the runs before its first day), so following the plan after a setup-day run never lifts it. A plan made from declared km or a few runs is also lifted by a 4-week log that appears later (a Strava or Health import, `weeklySource: 'log'`); a plan made from a log (`weeklySource: 'log'` since 0.9.2) never is. The kind follows the coming weeks' km (same within 5 %: `update`, stored without a word). A Strava or account twin keeps the lift: `remapTraining` renames its run ids. Only up from what was asked; never for a beginner or walk-to-run. The app calls it after a run is added, edited, deleted, merged or imported: the lift's text joins the change's toast (its Undo takes both back; the delete, Strava, Health, backup and account-merge toasts say it too), or gets its own toast with an Undo (of a lift: no new lift for 14 days, `dismissed` key `rebase:<plan id>`). | owner | inference | **verify** |
| `keepQualityShare`, compact warm-up, taper cap (0.9.1, owner) | A fast session that would otherwise be shrunk to a token (under 5 min of work) or dropped takes a compact warm-up first (10 min jog and 4 strides, no drills; 5 min cool-down; the text says so). A build week too small for its sessions drops strides first, then shortens an easy long run (only when that alone makes the week fit and the fast session is worth it) down to 0.38 × the week, the fast session + 0.5 km and the longest run of 30 days, never in a race's specific phase. A taper week after an unfinished week (`lightWeek`, `volumeHold`) is no bigger than that week's cap. Fitness build weeks rotate intervals, cruise, intervals, 10 km pace: a VO2max session every other build week. Coaching review: a week under 30 km takes the compact warm-up before any cut of its main set (3 × 800 m stays whole beside an 8 km long run); a week still short of its target first gives a cut main set its reps back (then the full warm-up), within the long run and the hard minutes, and a session whose main set is whole gets the longer warm-up jog first (a compact one too: its km hold the easy run beside the long run); a cut one gets it only when the week is still short. What the easy share and the two-longest-runs safety net take from the fast sessions after the easy runs were sized goes back as easy running (the easy runs 3+ days from the long run, then a longer warm-up jog on such a fast day), so fitsDays does not lower a 4-5 day week in a spiral. Intervals, cruise intervals and tempo grow with the plan-wide index; race-pace work (half / marathon / 10 km pace) keeps the phase's own index and ramps up again in the specific phase. A week with a single fast day (`MENU_SINGLE`): a 5 km plan alternates intervals and cruise intervals in the build phase and runs intervals, intervals, cruise in the specific phase (two fast days keep the two-slot menu). Strides may stand on an easy day two days before the long run (not on the day before it); hill sprints stay away from it. Three running days, 5 km and fitness plans: the long run grows past the longest run of 30 days only while the one easy run keeps 30 min (`longRun.easyMidMinutes`), and only beside a really logged long run of 30 days (a declared or planned one does not count, so a week far ahead previews its long run without this hold and may get a shorter one once the long runs before it are logged); it never holds the long run below that easy run or below the fast session (compact in a week under 30 km) + 0.5 km, so the fast session keeps its place. `strain.floorShare`: a very hard week eases once (0.90 ×), then holds, never under 0.70 × the plan's weekly km. | owner; Daniels (I-pace work in every phase after the base) | inference | **verify** |

`PARAMS` keys beyond the spec (all **inference** unless noted, documented in `planner.js`): `longRun.raceShareMin` / `raceShareWarn` (§14.2), `longRun.noLongBeforeRaceDays` (6: no long run in the last days before the goal race, whatever its weekday); `planWeeks.walkToRun5k` (after the 9 NHS weeks a 5 km plan needs 1–12 more weeks, default 5) and `planWeeks.maxWeeks` (60); `raceSharpen` (10 km race week keeps 3–4 × 1 km 4–5 days before, convention); `longRun.growthKm` / `recoveryFactor` / `minKm` (1 km, 0.75, 2 km); `weeklyGrowth.peakMinKm` (5k 10, 10k 18, half 25, marathon 40, fitness 8 km: what a very small runner builds towards, inside the weekly caps); `sessions` (easy ≥ 2 km and ≤ 70 min, recovery 20–40 min, strides, hill sprints, medium-long 105 min, pyramid from 45 km/week; report §7, convention); `effortPace` (paces for effort-based plans as fractions of the easy pace; fallback 7:00, beginner 8:00, walk 11:00 /km; `capacity` 6:00: what a runner's days hold in the skeleton - peak and long-run cap - when neither a score nor a run of the last 60 days, today's included, shows the pace, so a plan made from 28+ km on three days is not frozen at its first week; without a score one or two logged runs count no faster than it there either (a fast run of the setup day does not lift a declared plan), while a log of 3+ easy runs in the 60 days keeps its own pace, and a hard run (effort 8+, all out) is no easy pace; the weeks themselves are sized and capped with the real paces); `warmup` extension (extra easy volume of a quality day goes into a longer warm-up, up to +10 min, and cool-down, up to +5 min).

### 5.3 Gates

| Gate | Fails when | Consequence |
|---|---|---|
| `continuous30` | `intake.level === 'beginner'` (cannot run 30 min without stopping) | the plan starts with the `walkToRun` weeks (§9): 9, or 14 with two running days |
| `weekly16` | goal half and typical km < 16 | low-base length, 8 `bridge` weeks |
| `weekly30` | goal marathon and typical km < 30 (over ≥ 4 weeks) | low-base length, 8 `bridge` weeks |
| `long90` | goal marathon and `longestRecent` < 90 min | low-base length, 8 `bridge` weeks |

The gate thresholds other than `weekly30` and the bridge length are an **inference** (Resolution R11), status **verify**.

## 6. Session catalogue

The name keys are `planner.session.<type>.name`. Each name is ≤ 40 characters, which a test checks with the longest parameters. The main set is listed first in the UI ("Hlavní část"). Walk steps use `intensity: 'recovery', label: 'Chůze'`; jog recoveries use `'recovery'` with label `'Meziklus'`; standing rests use `'rest'` with `'Pauza'`.

| type | cs name | en name | Steps (Workout) | Target | runType | key |
|---|---|---|---|---|---|---|
| `easy` | Lehký běh {km} km | Easy run {km} km | 1 distance step (+ strides repeat 4–8× 20–30 s / 60–90 s) | HR {60, easyMax} if HRmax is known, else open; E range in the description | easy | – |
| `recovery` | Regenerační běh {min} min | Recovery run {min} min | 1 time step, 20–40 min | HR {60, recoveryMax} or open | easy | – |
| `runWalk` | Běh s chůzí {reps}× {run} / {walk} | Run-walk {reps}× {run} / {walk} | warm-up walk 5 min, repeat(run, walk), cool-down walk | open (effort) | easy | – |
| `long` | Dlouhý běh {km} km (or {duration}) | Long run {km} km | 1 step | HR easyMax or open | long | – |
| `longFastFinish` | Dlouhý běh {km} km se zrychleným závěrem | Fast-finish long run {km} km | easy part + last 3–5 km at the half pace range | pace | long | ✓ |
| `longMp` | Dlouhý běh {km} km s maratonským tempem | Long run {km} km with marathon pace | easy + repeat(MP segment, easy 1 km) | pace (MP 100–101 %) | long | ✓ |
| `mediumLong` | Středně dlouhý běh {min} min | Medium-long run {min} min | 1 time step, 90–120 min | HR or open | long | – |
| `hillSprints` | Lehký běh {km} km + sprinty do kopce | Easy {km} km + hill sprints | easy + repeat 4–8× 8–10 s open + walk down | open | easy | – |
| `hills` | Kopce {reps}× {m} m | Hill repeats {reps}× {m} m | warm-up block, repeat(200–300 m at 5 km effort, walk down), cool-down | open (effort) | intervals | ✓ |
| `fartlek` | Fartlek {min} min | Fartlek {min} min | warm-up block, repeat(fast, jog 2× longer), cool-down | open | tempo | ✓ |
| `tempo` | Tempový běh {min} min | Tempo run {min} min | warm-up block, 15–40 min step, cool-down | pace T (threshold) | tempo | ✓ |
| `subThreshold` | Úseky pod prahem {reps}× {km} km | Sub-threshold reps {reps}× {km} km | 8–10× 1 km / 5× 2 km / 3× 3 km, `rest` 60 s | pace `sub[len]` | tempo | ✓ |
| `cruise` | Prahové úseky {reps}× {km} km | Cruise intervals {reps}× {km} km | repeat(T, jog 60 s) | pace T | tempo | ✓ |
| `intervals` | Intervaly {reps}× {m} m | Intervals {reps}× {m} m | 5× 800 m to 5× 1 km, jog 2–3 min | pace I (97.5–100 %) | intervals | ✓ |
| `reps` | Krátké úseky {reps}× {m} m | Repetitions {reps}× {m} m | 8–12× 200–400 m, long rest | pace R | intervals | ✓ |
| `tenKPace` | Úseky {reps}× {km} km v tempu na 10 km | {reps}× {km} km at 10 km pace | 5–8× 1 km, 3–4× 2 km | pace 10K 100–102 % | intervals | ✓ |
| `halfPace` | Úseky {reps}× {km} km v tempu půlmaratonu / Souvislý běh {km} km v tempu půlmaratonu | {reps}× {km} km at half-marathon pace | Zlín ladder 3× 1 km → 4× 1 km → 3× 2 km → 5 km continuous, then 3× 3 km | pace HM 100–102 % | tempo | ✓ |
| `marathonPace` | Úseky {reps}× {km} km v maratonském tempu | {reps}× {km} km at marathon pace | 2–4× 5 km at 100–101 %, 1 km at 89 % between | pace | tempo | ✓ |
| `pyramid` | Pyramida {km} km | Pyramid {km} km | 4 km Z2, 3 km MP, 1 km easy, 2 km HM, 1 km easy, 1 km 10K | pace per step | tempo | ✓ |
| `timeTrial` | Kontrolní test 5 km | 5 km time trial | warm-up block, 5 km open labelled "Naplno", cool-down (as the library `test5k`) | open | test5k | ✓ |
| `talkTest` | Test 20 min konverzačně | 20 min conversation test | 1 time step of 1200 s, label "Konverzačně" | open | easy | ✓ |
| `tuneUp` / `race` | Přípravný závod {distance} / Závod {distance} | Tune-up race / Race {distance} | warm-up per report §11, race distance open | open | race | ✓ |

The warm-up block of a quality session is `PARAMS.warmup`.

Phase names (`planner.phase.*`): `base` Základní příprava / Base phase · `build` Tempová příprava / Build phase · `specific` Specifická příprava / Specific phase · `taper` Ladění formy / Taper · `race` Závodní týden / Race week · `walkToRun` Od chůze k běhu / Walk to run · `bridge` Příprava na plán / Getting ready. The week kind `recovery` is Odlehčovací týden / Recovery week.

Zone names (`planner.zone.*`): Z1 Regenerace, Z2 Základní vytrvalost, Z3 Tempo, Z4 Práh (ANP), Z5 Intervaly. A "Tempový běh" always shows its target pace, because Czech "tempo" is broader than English threshold.

Words that must never appear in any registered string (i18n test): "výběh", "indiánský běh", "VDOT".

Single-value targets (T, R, 15K, HM pace on 2 km) need a pace *range* for watches: 100–102 % (`pctOfPace(p, 1.02)` … `p`, D11). Intervals use 97.5–100 % and easy runs 65–74 %.

## 7. State schema v3

### 7.1 Schema

```js
{
  schemaVersion: 3,
  profile: { name, goalDistanceKm, targetSeconds, days, onboarded,
             goalType: 'race' | 'fitness',              // NEW (v2 -> 'race')
             raceDate: 'YYYY-MM-DD' | null,              // NEW
             birthYear: integer | null },                // NEW, optional, only the Tanaka fallback (never in predictions)
  runHistory: [Run],                                    // Run gains optional fields, see below
  recoveryLogs: [{ date, sleepHours, fatigue, soreness, note,
                   readiness: 1..5 | null,               // NEW subjective recovery (Nuuttila)
                   ill: boolean | null, pain: boolean | null,  // NEW readiness questions
                   restingHr: 30..120 | null }],         // NEW morning resting HR
  training: {                                           // NEW subtree
    intake: { level: 'runner'|'beginner'|null, weeklyKm: 0..300|null, longestKm: 0..100|null,
              weeklyHours: 'lt5'|'5to8'|'gt8'|null, injury: boolean|null, at: date|null, singles?: boolean /* kept for the next plan */ },
    safety: { screening: { version: 1, at: date, answers: [bool × 7], cleared: bool } | null,   // §8 (replaces the spec's `parq`)
              firstMarathonAdvice: date|null },
    plan: null | { id, createdAt: date, rulesVersion: 1, status: 'active'|'archived',
                   goal: { type, meters|null, raceDate|null, targetSeconds|null },
                   startDate /* Monday */, inputs: { level, weeklyKm, longestKm, days, weeklyHours, singles: bool },
                   test: { kind: 'timeTrial'|'talkTest', sessionId: 'plan-YYYY-MM-DD' } | null,
                   weeks: [{ start /* Monday */, phase, kind: 'build'|'recovery'|'taper'|'race'|'test',
                             plannedKm /* null only in walkToRun */, plannedLongKm /* km | null */, tuneUp?: true }] }, // <= 60 weeks
    history: [{ id, goal, startDate, endDate, status: 'archived'|'finished', test? }], // archived plans, <= 20; test { kind, sessionId }
    fitness: [{ at: date, score /* 2 dp */, source: 'initial'|'race'|'test'|'trend'|'retest'|'revert', runIds: [], fromScore|null,
                fromMeters?, weeklyKm? /* basis of its paces, §14.6 */ }], // <= 100
    dismissed: [{ key, at }],                                                         // declined proposals, <= 200
    overrides: [{ date, kind: 'skip'|'move'|'shorten'|'easy'|'rest'|'keepVolume', to?: date, at, reason?: code }], // <= 500
    predictions: [PredictionLogEntry]                                                // <= 200
  },
  // unchanged from v2: legacyMilestones, ignoredStravaIds, ignoredHealthIds, plannedWorkouts, exportLog, theme, language,
  //                    strava, intervals, health, ui
}
Run += { feel?: 'easier'|'asPlanned'|'harder'|null, completion?: 'full'|'partial'|'stopped'|null,
         pain?: { area: 'knee'|'groin'|'calf'|'foot'|'other', level: 0..10|null } | null,
         course?: 'fast'|'normal'|'hard'|'very'|null, allOut?: boolean|null, planSessionId?: 'plan-YYYY-MM-DD'|null }
PredictionLogEntry = { id: '<raceDate>|<meters>', raceDate, meters, frozenAt: date, late: bool, modelVersion, rulesVersion,
  anchor: { runIds, meters, seconds, score, ageDays, quality }, weeklyKm, seconds, p50, p80, lowConfidence, outOfRange, flags,
  personalBias, shadow: { riegel106, danielsGilbert },
  result: null | { runId, seconds, residual /* ln(actual/pred) */, course, allOut } }
```

The default `training` (`VeyvoStore.DEFAULT_TRAINING()`, also `emptyTraining()` in the fixtures):

```js
{ intake: { level: null, weeklyKm: null, longestKm: null, weeklyHours: null, injury: null, at: null },
  safety: { screening: null, firstMarathonAdvice: null },
  plan: null, history: [], fitness: [], dismissed: [], overrides: [], predictions: [] }
```

### 7.2 Field rules

- **Runs.** The six new run fields are optional: a missing field means unknown, the same as `null`. The normalizer writes a field only when the input has it (valid value or `null`), like the existing optional run fields. Invalid values become `null` with `run-field-invalid`; unknown extras are kept. Manual runs may carry `averageHeartrate` / `maxHeartrate` (0 < bpm ≤ 300). `planSessionId` names the session the run was logged for; it may differ from `run.date` (a moved session).
- **Recovery logs.** A normalized v3 log always carries all nine keys (`null` when unknown). A log holding only `restingHr` or `readiness` is not empty.
- **Profile.** `goalType` defaults to `'race'`; `raceDate` is a date key or `null`; `birthYear` is 1900 … (year of `today` − 10). For `goalType: 'fitness'`, `raceDate` is `null` and `targetSeconds` is ignored by the planner (it may stay set).
- **Fitness entries** are sorted by `at`; `score` is rounded to 0.01 (R5). The accepted score is the last entry.
- **Plan.**
  - `startDate` is a Monday after `createdAt` and equals `weeks[0].start`; weeks are consecutive Mondays, 1–60 of them.
  - `test.sessionId` is dated after `createdAt` and at most 7 days before `startDate`: the first test may fall in the pre-week between plan creation and `startDate` (R12). A `timeTrial` requires `safety.screening.cleared === true`; beginners always get `talkTest`.
  - Race plans: the last week has `kind: 'race'` and contains `goal.raceDate`; exactly one race week.
  - Fitness plans: `goal = { type: 'fitness', meters: null, raceDate: null, targetSeconds: null }`, `test` may be `null` (anchored by a race); the stored weeks are whole 4-week blocks ending in a recovery week (R9).
  - `plannedKm` and `plannedLongKm` **exclude race sessions** (tune-up and goal race). A `tuneUp` week has `kind: 'build'` and `plannedLongKm: null` (the tune-up replaces the long run); a race week has `plannedLongKm: null` (R3). In `walkToRun` weeks both are `null` (the weeks are time-based, §9).
  - The stored weeks are the skeleton (intent). `materialize` turns them into `targetKm` with the hard caps and the actual-volume rules; the stored values are never rewritten by adaptation.
  - `inputs.days` is a copy of `profile.days` at generation time.
  - `id` is an opaque non-empty string, unique within `history` (the fixtures use `pl-<createdAt>-<suffix>`). `generate` proposes `pl-<today>-<goal key>`; `VeyvoStore.startPlan` keeps ids unique: when the active plan or `history` already uses the id (a plan regenerated on the same day for the same goal), the stored plan gets `<id>-2`, `<id>-3`, …. The input is not mutated and the previous plan moves into `history`, so read the stored id from the result's `plan`.
- **Overrides.** `kind: 'move'` has a `to` date different from `date`. Overrides with `at` before `plan.createdAt` belong to an earlier plan and are ignored.
- **Optional plan fields** (kept by `normalizePlan`): `inputs.lowBase: true`, `test.purpose: 'retest'`, `test.setAt`, `test.key`, `realignedAt`, `doseAt`. **Optional fitness fields**: `fromMeters`, `weeklyKm` (§14.6).
- **Fixed point.** The fixture states are already normalized: v3 `VeyvoStore.migrate(state)` must return a deep-equal state (checked in `tests/plan-contract.test.js` once the v3 store lands).

### 7.3 Derived, never stored

The assessment, zones, predictions and projection, materialized weeks/days/sessions and their Workouts, weekly targets and their reasons, readiness verdicts, run classification and load (effort × minutes), proposals, adaptation ladder state, realism, accuracy metrics (MAPE, median bias, 50 %/80 % coverage, shadow comparison), the screening's validity, and `paces`.

### 7.4 Runtime derived fields (WP-C)

- **`runs-model.js`.** `PAIN_AREAS`, the cs/en pain words and `PAIN_RE` move from `run-dialog.js` into `VeyvoRuns.PAIN_AREAS`, `VeyvoRuns.parsePainLine(note)` and `VeyvoRuns.painOf(run)`. `painOf` returns `run.pain` or the parsed trailing note line, so the planner sees pain from 0.5 notes. The run dialog imports them.
- **Strava max HR.** `max_heartrate` maps to `maxHeartrate` in `electron/main.js` and `app.strava.toRun`.
- **`app.js computeDerived`** adds:
  - `training`: `VeyvoStore.normalizeTraining(state.training)` (the default subtree when it cannot be read);
  - `fitness = VeyvoFitness.assess(...)` (an `Assessment`), or `null` with `fitnessError: 'fitness-failed'` when it threw;
  - `plan = VeyvoPlanner.materialize(...)` (a `Materialized`) for an **active** stored plan, else `null`. `planError` is `'planner-missing'` (no planner loaded), `'planner-failed'` (materialize threw) or `'proposals-failed'`, else `null`;
  - `planCheck`: `VeyvoPlanner.validatePlan(plan, { runs })` as a runtime guard (violations are reported, the plan still shows), or `null`;
  - `proposals` (`Proposal[]`, declined keys filtered out once more), `readinessToday` (`{ level, reasons }` when there is a session or a recovery log today, else `null`), `prediction` (`fitness.goal`, with `projection` when a plan exists), `accuracy` (`accuracyOf(training.predictions)`: `{ n, mape, medianBias, coverage50, coverage80, shadow: { riegel106, danielsGilbert }, entries }`, metrics `null` while `n` is 0; only entries with `late: false` count);
  - `safety` (`{ answered, valid, cleared, expired, yes, doctor, intensity }`: the health answers as of today; `doctor`: show the persistent note) and `testAdvice` (`VeyvoPlanner.testAdvice`, `null` when it threw);
  - `paces = fitness.accepted && fitness.zones ? VeyvoFitness.legacyPaces(fitness.zones, { targetSeconds }) : null` with an active plan, a beginner intake or a "yes" in the health questions (everything runs by feel until a score is accepted, ui M3), `derivePaces(…)` otherwise (`targetSeconds` only for a 5 km goal). The source is visible in `paces.basis`: `legacyPaces` sets `basis.source: 'fitness'` and `basis.score`; `derivePaces` has no `basis.source`;
  - `nextSession.source` gains `'plan'` (`{ source: 'plan', date, templateId: null, planned: null, session, workout }`), from `plan.today` or `plan.next` on a day without a logged run, with priority booked library session (on or before that date) > plan > engine;
  - `weekStrip[i].planSession` (the `Session` on that day or `null`; the pre-week and post-race days count too).
- **Error isolation.** A throw inside the planner or fitness must not brick the app: catch it, set `plan: null, planError: code` (or `fitness: null, fitnessError`), and log to the console.
- **Bookkeeping writes.** `maybeFreezePredictions()` runs at start, on the `'today'` event and after `'state'` (debounced). For each plan race or tune-up session with `raceDate − 7 ≤ today` and no entry, it calls `Store.freezePrediction` (`render: 'shell'`). A race logged with no entry gets one with `late: true`, excluded from honest metrics. When a race run linked by `planSessionId` (or type `race` within ±3 days of `raceDate` at the goal distance ±3 %) appears, it calls `attachPredictionResult`. The pure helper is `predictionsDue(state, today, { materialized }?) -> { freeze: [PredictionLogEntry], attach: [{ id, result }] }`, exported as `VeyvoUI.app.predictionsDue` (and `app.plan.predictionsDue(state?, today?)`). A passed race with no logged run gets no entry. `app.accuracyOf(predictions)` is exported too, and `app.deriveFrom(state, today)` runs `computeDerived` on any v3 state (tests).

### 7.5 Runtime actions (`VeyvoUI.app.plan`, WP-C)

Every action goes through `app.update` (save, re-render, `'state'` event, the toast) and returns its result `{ ok, state, prev, result, errors? }`. The last argument is optional `update` options; they replace the defaults (`toast: false` shows none). Plan-engine store helpers carry the undo op `training`.

| Action | Does | Errors |
|---|---|---|
| `setGoal(patch)` | `VeyvoStore.setProfile` with the goal fields (`goalType`, `raceDate`, `birthYear`, `goalDistanceKm`, `targetSeconds`, …). Undo. | the `setProfile` codes (`race-date-past`, `birth-year-invalid`, `goal-type-invalid`, …) |
| `setIntake(patch)` | `VeyvoStore.setIntake` (`at` = today). | `input-invalid`, `today-invalid`, `intake-invalid` |
| `recordScreening(answers)` | `VeyvoStore.recordScreening` with 7 booleans (§8). | `input-invalid`, `today-invalid`, `screening-invalid` |
| `recordFirstMarathonAdvice()` | `safety.firstMarathonAdvice = today` (`render: 'shell'`). | `today-invalid` |
| `generate(extra?)` | `VeyvoPlanner.generate` on the current state with `previous: training.plan` and `extra` (§4.1: `testDate`, `testKind`, `singles`). Stores nothing; `null` without a planner. | — (the `generate` result) |
| `create(input, options?)` → `{ ok, state, plan, warnings, errors: [{ code, params }] }` | ONE update with one Undo, over the pure `createState(state, input, today)`: `setProfile` → `updateRun(allOut)` (only the runner's own answers; skipped with `noRace`) → `setIntake` → `recordScreening` → `recordFirstMarathonAdvice` → `startPlan` (the given `plan`, else `generate` with `testDate`, `testKind`, `singles`) → `acceptFitness('initial')` with its basis when `acceptInitial`. `noRace`: no race anchors THIS plan and no run changes. Undo is one batch token that takes back this action only. | store codes, `generate` errors (with `params`), `planner-missing`, `planner-failed`, `plan-invalid`, `test-date-invalid`, `test-date-blocked`, `storage-full` |
| `createState(state, input, today)`, `checkTestDate(date, { runs, today })` | The pure write behind `create` (plan setup previews with it, so the preview is the plan) and the check of a picked test day. | as above |
| `acceptProposal(proposal \| key, { date?, option? })` | Pace proposals: `acceptFitness` with source `initial` / `race` or `test` (anchor, by the evidence run's type) / `trend`, with `fromMeters` and `weeklyKm` of `Proposal.action`, plus `declineProposal(key)` so it is not offered again; one Undo restores both. Plan proposals: `VeyvoPlanner.applyProposal` (`date` for a re-test, `option` for a dose increase) saved in place with `VeyvoStore.updatePlan` (same plan id, `profile.days` follows one more run a week; one Undo). Nothing opens plan setup. | `proposal-invalid` (unknown key), `fitness-invalid`, `planner-missing`, the `applyProposal` errors, `plan-invalid` |
| `declineProposal(proposal \| key)` | "Ponechat současná" / "Teď ne": the key goes into `training.dismissed`; the toast speaks about paces or about the plan. Undo. | `today-invalid`, `proposal-invalid` |
| `revertPaces()` | `acceptFitness({ source: 'revert' })`: back to the score before the last accepted change. Undo. | `fitness-invalid` |
| `addOverride({ date, kind, to?, reason? })` | One override per date and kind. Undo. | `input-invalid`, `today-invalid`, `override-invalid` |
| `removeOverride(date, kind?)` | Every override of that date when `kind` is left out. Undo. | `override-not-found` |
| `archive()` | "Ukončit plán": the active plan moves into `history`. Undo. | `today-invalid`, `plan-not-found` |
| `runFeedback(runId, patch)` | `VeyvoStore.updateRun` with the feedback fields (`feel`, `completion`, `pain`, `course`, `allOut`, `planSessionId`, `effort`, HR, …). Undo. | the `updateRun` codes |
| `readiness(log)` | Today's readiness check-in: `VeyvoStore.upsertRecovery({ date: today, ...log })`. | the `upsertRecovery` codes (`resting-hr-invalid`, `recovery-empty`, …) |

Any action can also fail with `storage-full` (the save failed, nothing changed). Built-in actions for plan buttons: `plan-setup` (`data-reason`, default `'settings'`), `proposal-accept` / `proposal-decline` (`data-proposal` = key), `paces-revert`, `plan-override` (`data-date`, `data-kind`, `data-to`, `data-reason`), `plan-override-remove`.

### 7.6 Plan setup dialog (`planSetup`)

`app.dialogs.open('planSetup', { reason })`, `reason`: `'onboarding'` | `'settings'` (default, also for unknown values) | `'regenerate'` | `'beginnerSwitch'` | `'screening'`.

| Reason | Opened from | Steps |
|---|---|---|
| `onboarding` | the end of onboarding | no goal step (onboarding just asked it) |
| `settings` | Settings › Plán a zdraví, the plan page's empty state, the `plan-setup` action | all that apply |
| `regenerate` | "Nový plán" (plan page, a changed goal in Settings, a finished plan) | all that apply, health questions always |
| `beginnerSwitch` | the plan page when the test rated a runner as beginner | no goal step; level `beginner`; opens at the summary (at the health questions while they are unanswered) |
| `screening` | "Projít zdravotní otázky znovu" (Settings) | **only the health step**. The last button saves the answers with `VeyvoStore.recordScreening` and closes; nothing is regenerated. When a plan is active and the cleared verdict changed, the toast offers "Nový plán" (`planSetup { reason: 'regenerate' }`). |

The steps are `goal`, `running`, `race` (runners only), `health`, `first`, `summary` (`stepsFor`). `health` is shown before **every** plan without a valid answer (beginners too), for a first marathon, and always for `regenerate` and `screening`. `first` follows what the planner really schedules (`firstTest`): a time trial, a talk test (health answers, beginner, or too little running), or no test (a race anchors the plan, paces are already confirmed, or the race leaves no day). "Nemám závod" / "Pro tento plán ho nepoužít" only sets `noRace`.

The summary previews with the same input (`planInput`) and code (`createState`) as "Vytvořit plán". A refused plan is never a dead end: `fixesFor(errors)` gives "Posunout závod na …" (`earliestRaceDate`), "Změnit datum" (the goal step opens, also after onboarding), the shorter goals and Kondice, the running days or another test day. Onboarding checks the race date with the same `raceDateError` (two to 60 plan weeks), and a target time under `VeyvoRuns.worldRecordSeconds` is refused everywhere. The medical-device notice stands next to the health questions and in the summary; `VeyvoUI.planSetup.safetyNote()` is the persistent doctor / questions note of Plan and Home.

Pure helpers (no DOM, no clock), on `VeyvoUI.planSetup` together with `MESSAGES`: `SCREENING_VERSION`, `SCREENING_IDS`, `STEPS`, `PRESETS`, `GOAL_METERS`, `RACE_DISTANCES`, `COURSES`, `HOURS`, `presetOf`, `parseTime`, `parseNumber`, `snapStd`, `goalOfDraft`, `screeningStatus` (`{ status: 'none'|'expired'|'cleared'|'notCleared', at, answers }`), `screeningOf`, `firstMarathon`, `candidateRows`, `anchorOf`, `stepsFor`, `effectiveScreening`, `testChoice`, `firstTest`, `testDays` (the days of `testWindow`, without those next to a hard run or the race), `raceDateRange`, `raceDateError`, `draftFromState`, `draftKey`, `validateStep`, `profilePatch`, `intakePatch`, `planInput`, `summary`, `fixesFor`, `applyFix`, `longestIn30`.

## 8. Health screening (replaces PAR-Q+)

VEYVO does **not** use PAR-Q+ text (D7). **Every plan needs the questions** (beginners too, before anything else): `generate` warns `screeningMissing` without a valid answer and plans without all-out, I, R, hill and sprint work until then. Plan setup asks its own seven plain-language questions, based on general pre-participation screening logic. It shows them before every plan without a valid answer, always for a first marathon, always for a new plan (`reason: 'regenerate'`), and always for "Projít zdravotní otázky znovu" (`reason: 'screening'`, health step only, saved without regenerating; §7.6). Each answer is an `Ano | Ne` / `Yes | No` segmented control. The answers are stored in this order in `training.safety.screening.answers` (`true` = yes).

| # | id | cs | en |
|---|---|---|---|
| 1 | `heart` | Máš srdeční onemocnění zjištěné lékařem? | Do you have a heart condition diagnosed by a doctor? |
| 2 | `chestPain` | Bolí tě někdy na hrudi, v klidu nebo při námaze? | Do you ever get chest pain, at rest or during exercise? |
| 3 | `faintDizzy` | Došlo u tebe za posledních 12 měsíců k omdlení nebo silné závrati? | In the last 12 months, have you fainted or had severe dizzy spells? |
| 4 | `boneJoint` | Máš potíže s kostmi, klouby nebo zády, které se při pohybu zhoršují? | Do you have a bone, joint or back problem that gets worse with exercise? |
| 5 | `doctorLimit` | Doporučil ti lékař omezit pohyb nebo se vyhnout velké zátěži? | Has a doctor told you to limit physical activity or avoid hard exercise? |
| 6 | `pregnancy` | Jsi těhotná nebo jsi v posledních 6 měsících rodila? | Are you pregnant, or have you given birth in the last 6 months? |
| 7 | `recentIllness` | Máš teď horečku nebo jinou akutní nemoc, nebo se z ní ještě zotavuješ (posledních 14 dní)? | Do you have a fever or another acute illness now, or are you still recovering from one (last 14 days)? |

Texts around the questions:

| Key (`planSetup.screening.*`) | cs | en |
|---|---|---|
| `intro` | Než sestavíme plán, odpověz na 7 krátkých otázek o zdraví. VEYVO odpovědi nikam neposílá. | Before we build the plan, answer 7 short health questions. VEYVO does not send your answers anywhere. |
| `doctor` | Než začneš s maximálním výkonem, poraď se s lékařem. Do té doby plán vychází z úsilí, bez testu naplno. | Talk to a doctor before any all-out effort. Until then the plan is based on effort, with no all-out test. |
| `again` | Projít zdravotní otázky znovu | Go through the health questions again |
| `expired` | Zdravotní otázky jsou starší než rok. Projdi je prosím znovu. | Your health answers are over a year old. Please go through them again. |

The `doctor` text is a danger callout. Per the design rules it has no emoji or icon-only meaning.

Logic:

- `cleared = answers.every(a => a === false)`, stored with `version: 1` and the date `at` (`recordScreening`).
- **Any "yes"** (also one given after the plan was made): no all-out session anywhere in the plan. No `timeTrial` (the first test and re-tests become `talkTest`), no `tuneUp` race and no `hillSprints`; what else is left is `intensityLevel` (§5.2 `screening`). The goal race keeps its `race` session on its date, because it is the runner's own event, with the reason `screeningNotCleared` and the doctor note (R13). Paces still come from an accepted race anchor if one exists. Without one, the plan starts by effort.
- **Validity: 12 months.** The screening is valid while `today < at + 1 year` (same calendar date). An expired screening counts as not answered: before the next all-out session the planner treats it as not cleared, and the UI shows `expired` with the questions.
- A change of the question set bumps `version`. A stored record with an older version counts as not answered.
- **First marathon.** Plan setup also shows the one-time recommendation to see a doctor before marathon training when the runner knows of heart disease, has had chest pain or fainting on exertion, or has a family history of sudden death under 50 (Plans report, §Regenerace). It records `safety.firstMarathonAdvice = today`.
  - cs: "Před přípravou na první maraton doporučujeme prohlídku u lékaře, zvlášť pokud máš nemoc srdce, bolest na hrudi nebo omdlení při námaze, nebo pokud v rodině někdo náhle zemřel před 50. rokem."
  - en: "Before training for your first marathon we recommend a check-up with a doctor, especially if you have heart disease, chest pain or fainting during exercise, or a family history of sudden death before 50."

## 9. Walk-to-run (NHS Couch to 5K)

The `walkToRun` phase follows the NHS Couch to 5K plan: 3 runs a week with rest days between, 9 weeks. Every run starts with a 5-minute brisk walk and ends with a 5-minute walk (the `runWalk` warm-up and cool-down walk steps). Transcribed on 2026-11-29 from <https://www.nhs.uk/better-health/get-active/get-running-with-couch-to-5k/couch-to-5k-running-plan/>. The totals include the 5-minute walks and were cross-checked. **Re-check against the NHS page or PDF before release** (spec §8).

| Week | Run | Main set (in order) | Total |
|---|---|---|---|
| 1 | 1–3 | run 60 s, walk 90 s, × 7, then run 60 s (8 runs) | 28:30 |
| 2 | 1–3 | run 90 s, walk 2 min, × 5, then run 90 s (6 runs) | 29:00 |
| 3 | 1–3 | run 90 s, walk 90 s, run 3 min, walk 3 min, run 90 s, walk 90 s, run 3 min | 25:00 |
| 4 | 1–3 | run 3 min, walk 90 s, run 5 min, walk 2:30, run 3 min, walk 90 s, run 5 min | 31:30 |
| 5 | 1 | run 5 min, walk 3 min, run 5 min, walk 3 min, run 5 min | 31:00 |
| 5 | 2 | run 8 min, walk 5 min, run 8 min | 31:00 |
| 5 | 3 | run 20 min continuous | 30:00 |
| 6 | 1 | run 5 min, walk 3 min, run 8 min, walk 3 min, run 5 min | 34:00 |
| 6 | 2 | run 10 min, walk 3 min, run 10 min | 33:00 |
| 6 | 3 | run 25 min continuous | 35:00 |
| 7 | 1–3 | run 25 min continuous | 35:00 |
| 8 | 1–3 | run 28 min continuous | 38:00 |
| 9 | 1–3 | run 30 min continuous | 40:00 |

Mapping to sessions:

- Uniform sets (weeks 1–2) are one `repeat(run, walk)` plus a final run step. Mixed sets (weeks 3–6) are a flat list of run and walk steps. Continuous runs (week 5 run 3 onward) are one time step. All of them are `runWalk` sessions (week 5 run 3 onward with no walk steps inside), well under 50 FIT steps.
- On a runner's 4–7 days, the walk-to-run phase still uses only 3 sessions a week, on non-consecutive days (two when the days do not allow three); a beginner needs at least two running days (`beginnerDays`). The other days are rest.
- **Order**: the 27 sessions are a sequence. A session is passed when its run is complete (`completion: 'full'`, or ≥ 80 % of its time and not `partial` / `stopped`, without pain ≥ 4); the next planned session is always the next unpassed step, so nothing is skipped, also with two running days (14 weeks) or missed runs. Weeks stored as `base` stay `walkToRun` until two of the three 30-minute runs are done. After a break the pointer steps back (§5.2 `breakLadder`).
- **Placement**: everyone starts at week 1 (D5). The talk test does not skip weeks, because it does not record continuous running time. Skipping weeks by test result is a TODO for a later `RULES_VERSION`.
- **No recovery weeks** are inserted in `walkToRun` (R8). NHS's own advice is to repeat a week when it felt too hard, so `adaptation` offers "repeat this week" (`ladder: 'repeatWeek'`) instead.
- **Graduation**: after week 9 (30 min continuous) the beginner becomes a runner for the rest of the plan. Base content follows (`easy`, `long`), the first runs at most 1.10 × the 30 continuous minutes, and a `timeTrial` is offered once the screening is cleared and the runner runs far enough (M1).
- Walk steps are `intensity: 'recovery', label: 'Chůze'`; run steps are `active` with an open target (effort: "tak, abys mohl mluvit").

## 10. Fixture states

`tests/fixtures/plan-states.js` (CommonJS). Every access to `F.<name>` returns a fresh deep copy. `F.TODAY[name]` is the date the state is meant to be read at, and `F.EXPECT[name]` holds the derived inputs this contract fixes (verified by `tests/plan-contract.test.js` with an independent reading of §3). Also exported: `NAMES`, `SCREENING_IDS`, `SCREENING_VERSION`, `emptyTraining()`, `fresh(name)`, `addDays(key, n)`.

All runs are **synthetic**. The stored plan skeletons are hand-built from §5 so `materialize` gets realistic input. They are not the golden output of `generate()`: the golden `halfRunner` plan is WP-B's own reviewed snapshot.

| Fixture | TODAY | Shape | EXPECT highlights |
|---|---|---|---|
| `ownerV2` | 2026-11-27 (Fri) | The owner's profile shape after the v2 → v3 migration: 9 manual runs on Tue + Sun, 5 km goal 20:00, no plan (`training` = default). The latest 5 km in 21:02 is confirmed all-out (`allOut: true`); an earlier effort-9 `run` is only a suggested candidate. | weekly 15.8 km (log, 4 weeks), longest 10.8 km, candidate score 46.95, flags `lowVolume` + `outOfRange`; 10 km 45:50, 50 % 43:32–47:54 |
| `halfRunner` | 2026-12-01 (Tue, week 1) | Half on 2027-04-11, Tue/Thu/Sat/Sun, Strava runs with HR. Plan created 2026-11-27, 19 weeks from 2026-11-30, tune-up in week 14. TT 25:00 on 2026-11-29 (`planSessionId`), initial score 38.31 accepted. Screening cleared. | weekly 40 km (8 weeks), longest 14 km, HRmax 189 observed, accepted 38.31 |
| `beginner` | 2026-11-30 (Mon, week 1) | Cannot run 30 min. Mon/Wed/Sat, 5 km race 2027-03-07 with no target. Screening has one "yes" (`boneJoint`). Talk test logged on 2026-11-28. 14 weeks: 9 `walkToRun`, base, build, race week. English UI, light theme. | weekly 6 km **declared** (only 3 log weeks), longest 2.8 km, status `beginner`, no candidates |
| `fitnessGoal` | 2026-12-02 (Wed, week 1) | Goal "Kondice", Mon/Wed/Sat, Apple Health runs (Garmin) with HR. Anchored by a 10 km race in 55:00 (2026-10-18), so no first test. 3 rolling blocks (12 weeks); week 1 Monday done as planned; one `move` override. | weekly 25 km, longest 11.5 km, accepted 35.77, HRmax 183 |
| `marathonLowVolume` | 2026-12-01 (Tue, week 1) | First marathon on 2027-05-30, Tue/Thu/Sun, 22 km/week, injury in the last year (3-week cycles), half in 2:05:00 on 2026-09-27 as the anchor. `weekly30` and `long90` (12 km in 84 min) fail → 26 weeks starting with 8 `bridge` weeks; tune-up half in week 20; first-marathon advice recorded. | weekly 22 km, longest 12 km, accepted 34.74, HRmax 179 |

The halfRunner TT reproduces the spec's reference runner (5 km 25:00 at 40 km/week). Its zones and predictions are the §5 WP-A acceptance values: E 6:03–6:42, T 5:17, half 1:58:27, 50 % 1:55:29–2:03:11.

## 11. Decisions

Owner decisions of 2026-11-29 on the spec's open questions (§7). In each case the owner took the spec's proposed default.

| # | Question | Decision |
|---|---|---|
| D1 | Extrapolation band scope | `EXTRAPOLATION_80` widens only the **80 %** range. The worked example stays exact (50 % 4:14:00–4:41:38). |
| D2 | Two-day availability | 1 quality session + the long run, quality every week, plus a visible suggestion to add a third day (reason code `addThirdDay`). |
| D3 | Phase proportions | base : build : specific = 1 : 2 : 2, labelled as a default (inference) in code and in the plan overview source line. |
| D4 | Quality caps below 30 km/week | Computed as if the week were 30 km (interim, verify against Daniels before release). Coaching review: build weeks of the build and specific phases with a score count up to 40 km (+2.5 km per build week, `qualityCap.progress`), so the fast main set grows over the plan. |
| D5 | Walk-to-run schedule | The full NHS Couch to 5K table is transcribed in §9. Everyone starts at week 1. |
| D6 | Readiness and adaptation thresholds | Named `PARAMS` / `VeyvoFitness.SIGNALS` values (§5), to be recalibrated on the runner's own data later. |
| D7 | PAR-Q+ | **No PAR-Q+ text.** VEYVO uses its own 7 plain-language questions (§8). Any "yes" means no all-out test, an effort-based start and a "talk to a doctor" note. Valid 12 months. |
| D8 | Masters cadence | Age is ignored. Recovery cadence depends only on level and injury. |
| D9 | Break of 15–20 days | From 15 days: restart base and schedule a re-test (Stryd). |
| D10 | First-test date and gap | No test within 2 days after a hard run (a key session or effort ≥ 8). |
| D11 | Watch tolerance for single-value paces | 100–102 % width. |
| D12 | Choices within documented ranges | Keep the spec's chosen values (cool-down 10 min, re-test every 6 weeks, tune-up 4/5/6 weeks). Where the spec gives only a range, use the range midpoint (long-run caps 75/105 min, medium-long 105 min, half/marathon default lengths 14/18 and low base 19/25). |

## 12. Contract resolutions

These are ambiguities in the spec that WP-E resolved while writing this contract. Each one is binding. Changing it means changing the contract.

| # | Ambiguity | Resolution |
|---|---|---|
| R1 | "weeks on or after the first logged run" in `typicalWeeklyKm` | A week counts when its **Monday** is on or after the Monday of the first run's week. Only complete weeks before the week of `today` count. (On the 0.5 harness seed this definition gives 14.55 km; the spec's 15.8 km for the owner includes the unfinished current week. The synthetic `ownerV2` is built so that 15.8 km is exact under this definition.) |
| R2 | "completed" in `longestRecent` | Any logged run dated `today − 30 ≤ date < today`, regardless of `completion`. The logged distance is what was run. |
| R3 | Does `plannedKm` include races? | No. `plannedKm` / `plannedLongKm` and the taper factors refer to training volume **excluding** race sessions. Tune-up and race weeks have `plannedLongKm: null`. |
| R4 | "novice" in the half long-run cap and the 1.30× rule | `inputs.level === 'beginner'` or a failed volume gate (low base). |
| R5 | Precision of stored scores | `training.fitness[].score` is rounded to 0.01. Displays use 1 decimal ("38,3"). |
| R6 | Anchor weight for goal `fitness` | The distance factor is 1. |
| R7 | Status of a beginner plan | `awaitingTest` until the talk-test run (`planSessionId === plan.test.sessionId`) is logged, then `active`. No proposal is needed. |
| R8 | Beginner recovery weeks (every 3rd) vs the NHS progression | Not inserted in `walkToRun`. The 3-week cadence starts with the first week after it. |
| R9 | Storage of rolling fitness plans | `generate` stores 3 blocks (12 weeks). `materialize` continues the 4-week pattern (3 build + 1 recovery, the last block's `plannedKm`) after them. The status never becomes `finished`. Re-tests are derived every 6 weeks from the last fitness entry and are not stored as week kinds. |
| R10 | "2–3 days in the specific phase" for key spacing | The hard minimum is 48 h everywhere. In the specific phase 72 h is a soft preference, used when the runner's days allow it. A literal 60 h midpoint would make the common Tue/Thu/Sat/Sun layout impossible. |
| R11 | Gate thresholds (`weekly16`, `long90`) and bridge length | `weekly16`: half and typical km < 16. `long90`: marathon and longest recent run < 90 min. Every volume gate gives 8 bridge weeks. Inference, verify. |
| R12 | First test before `startDate` | Allowed. The test session may fall in the pre-week, after `createdAt` and at most 7 days before `startDate` (the ui-plan flow books the TT on Sun 2026-11-29 for a plan starting Mon 2026-11-30). |
| R13 | "No all-out session anywhere" vs the goal race | The planner never schedules `timeTrial`, `tuneUp` or `hillSprints` when the screening is not cleared. The goal race keeps its `race` session (it is the runner's own event) with reason `screeningNotCleared` and the doctor note. |
| R14 | Optional run fields vs fixed recovery keys | New run fields are optional (absent = unknown). Recovery logs always carry all nine keys. |
| R15 | `typicalWeeklyKm.weeksUsed` when it falls back to the declared value | Still the number of counted log weeks (for example 3 for `beginner`). |
| R16 | "last week's actual" in `weeklyGrowth` at the plan start, after a gap and after a lighter week | (superseded in part by §14.1) (a) a week before `startDate` counts at least `plan.inputs.weeklyKm`, because the week a plan is made in is still running and has no plan sessions (its log alone would collapse week 1, e.g. to a 5 km week for a runner who logged only the test); (b) an elapsed plan week with zero runs is a light week (0.75 × the level), from 8 days without a run on the break ladder applies; (c) a recovery, taper or tune-up week completed to ≥ 85 % of what its sessions asked for is skipped, so the plan returns to the pre-recovery level (an unfinished one counts as run). Weeks not run yet use their planned sessions. |
| R17 | "within 14 days" for the first test vs a test in plan week 1 | `testWindow(today)`: from tomorrow to the earlier of today + 14 and the Sunday of plan week 1. A runner's `testDate` inside it is kept as chosen (no D10 gap search); outside it the planner picks and warns `testDateIgnored`. `testKind: 'talkTest'` only softens a due time trial. |

## 13. Differences from the implementation spec

These parts of the spec (`spec-060.md`) are superseded:

- `training.safety.parq` → **`training.safety.screening`** `{ version, at, answers, cleared }` (D7). The store helper `recordParq` → **`recordScreening(state, { answers }, { today })`** (undo op `training`), and the error code `parq-invalid` → **`screening-invalid`**. The planSetup step "Zdraví" holds the §8 questions, not PAR-Q+. The WP-B matrix dimension "PAR-Q {cleared, not}" means screening cleared or not.
- `VeyvoFitness.SIGNALS` is new (§2).
- `history[].status` is `'archived' | 'finished'`.
- `plannedKm` may be `null` (walk-to-run weeks only), and `plannedLongKm` may be `null` (R3).
- Defaults where the spec gave only a range: D12.
- Additions to the APIs (the spec's functions keep their meaning):
  - `VeyvoFitness`: `snapMeters`, `suggestedCandidates`, `hrCaps`, the options of §2.3, `Assessment.hr = { max, lthr, caps }` and `Assessment.suggested`, `Prediction.key` and `Prediction.personalBias` (§2.1).
  - `VeyvoPlanner`: `testWindow` and the `generate` inputs `previous`, `testDate`, `testKind`, `singles` (§4.1); `WALK_TO_RUN`, `MESSAGES`, `buildSession`, `makeCtx`, `screeningStatus`, `allOutAllowed`, `matchRaceResult`, `capsFor` (§4.2); the `Materialized` fields `pre`, `postRace`, `test`, `adaptation`, `meta` (§4); the race-pace quality caps `HM` / `MP` / `sub` (§5.2).
  - Runtime: `app.plan.*` and the derived fields `fitnessError`, `planCheck`, `training` (§7.4, §7.5); the `planSetup` reason `'screening'`, which asks only the health questions and saves them without regenerating (§7.6).

## 14. 0.6 review changes

What the training, UI and data reviews of 2026-11-30 changed in the engine. **This section wins over the text above.** The simulation harness `tests/fixtures/plan-sim.js` (used by `tests/planner-sim-*.test.js`) lives through plans day by day and checks the invariants of §14.1–§14.5; `tests/planner-review.test.js` has one test per finding.

### 14.1 Volume (C1, C2, M3, M4, M15)

The caps of §5.2 `weeklyGrowth` and `breakLadder`. Documented bounds, checked by the simulations: a target is never above 1.10 × the best of the last 6 weeks really run (1.20 in the first weeks of a rebuild; a held target may stay up to 1.50 × the level); right after a light week ≤ max(1.10 × it, 0.75 × the best recent week); a return week ≤ the ladder factor × the pre-break level. Week `reasons` hold **exactly one** volume reason: `volumeFollows` (`target`, `done`), `volumeHold` (`target`, `done`, `asked`), `lightWeek`, `rebuild` (`target`, `done`), `novice`, `effortLift` / `effortHold` / `effortEase` (`target`, `done`, `asked`; §5.2 `strain`), `repeatWeek` / `restartBase` (`days`, `n`, `pct`, `target`), `recoveryWeek`, `taper` / `raceWeek` (`pct`, `target`), `fitsDays`, or `stepBack` (walk-to-run). `params.target` always equals `week.targetKm` and is ≥ 1. Other week reasons: `tuneUpDropped`, `tuneUpTooLong`, `afterBreak`, `graduated`.

### 14.2 `raceUnsafe` (C5)

`generate` refuses a race (`ok: false`, `plan: null`) when the weeks before it do not hold walk-to-run + 8 bridge weeks (failed volume gate) + taper, or when the longest run the plan can reach is under `raceShareMin` of the race (5k, 10k 50 %, half, marathon 45 %). `params`: `weeks` (`n`), `neededWeeks`, `reachableKm`, `neededKm`, `raceKm`, `earliestRaceDate` (a Sunday that works, or `null` within 60 weeks), `alternatives` (race goals that work by that date, longest first, then `'fitness'`). The UI should offer "Změnit datum", the shorter goals and Kondice. A plan without a race date is extended instead (`planExtended`). During the plan, `raceAtRisk` (event) and the race reason `raceNotReady` say that the longest run of the last 42 days is under 0.9 × that share (for example after a break).

### 14.3 Tests (C7, M1, M2, M7, ui M7, ui M14)

`Materialized.test.state`:

| State | Meaning for the UI |
|---|---|
| `pending` | show the test card on `test.date` (`postponed`: today's readiness moved it; `kind` may be `talkTest` although `storedKind` is `timeTrial`: reasons `screeningNotCleared` or `testTooLong`) |
| `needsConfirm` | a time trial is logged (`runId`), the `initial` proposal waits |
| `done` | nothing to ask; with `pacing: 'effort'` and no proposal the plan runs by feel: do **not** say that paces wait for a test |
| `givenUp` | two test days passed: the plan is `active` by feel; the `retest` proposal (`testGivenUp`) offers a new day |

`test.problem` (event `testUnusable`) names why a linked run is not usable: `distance` (log only the 5 km), `stopped`, `notAllOut`, `implausible`. `findTestRun` recognises a test on any day, linked or not. The day of a missed or postponed test stays free (note `testRescheduled` / `testPostponed`). Re-tests (`purpose: 'retest'`, automatic after a break, or chosen) never set `awaitingTest`.

### 14.4 Health answers (M6, ui C1, ui C2)

`meta.intensity`: `full`, `moderate` or `easy`. `materialize` swaps every **pending** all-out session by the stored screening of today, whenever the plan was made. The persistent doctor callout: show while `screeningStatus(safety, today).cleared` is false and `screeningYes(safety).length > 0`; show the questions while it is not answered or expired. `testAdvice` decides whether Home and the library may offer a 5 km all-out (`allowed`), with `reasons`: `screening`, `beginner`, `planTest`, `volume`, `race`, `break`, `readiness`, `pain`, `recentHard`; `kind` is what may be offered instead.

### 14.5 Readiness (C3, C4, ui M10)

`readiness()` keeps its shape and gains the reason codes `runPain`, `runPainMild`, `recentIll`, `recentPain` (texts in `planner.readiness.reason.*`). Pass `runs`. Ask the check-in on test, tune-up and race days too. Offer only `session.readinessChoices` (or `readinessChoices(session, verdict)`): `[]` on a race, so never shorten or move it; use `planner.readiness.yellowRace` / `redRace` / `redTest` as the headline there.

### 14.6 Paces (M7, M9, M12)

Race paces are `zones(score, paceBasis(...))`: the distance and the weekly km of the moment the score was accepted. Entries should store `fromMeters` and `weeklyKm` (from `proposal.action`); without them they are derived as of the entry's date (`trend` keeps the basis of the entry it raises, `revert` the one it restores). Outside the model's range the paces stay ordered (volume ≤ 105 km/week, 10K ≤ 15K ≤ half ≤ marathon pace in s/km, marathon pace not slower than easy).

### 14.7 Plan proposals (ui M5)

§4.3. `retest` is offered after a break of 15+ days until tested, when a talk-test plan's runner runs far enough (`volumeReady`), when the first test was given up, when the score is older than 183 days, and after walk-to-run (`graduated`). None of them comes back after it was accepted or declined. `realign` keeps its key for the whole streak; accepting freezes the materialized targets into the coming weeks and sets `realignedAt` (missed sessions count from there). `doseIncrease` is not offered again for 42 days (`doseAt`, or declined), within 35 days of the race, after a recent break, or during walk-to-run. After the race there are no plan proposals.

### 14.8 Race day and after it (M5, M13, ui M10, ui M11)

- A race on Monday–Wednesday gets one more taper week at the race-week factor (the skeleton's phases end `taper, race`); no long run within 6 days before the race, no hard session within 3, one sharpening session in the last 7, at most 25 minutes the day before.
- `session.race` on `race` and `tuneUp` sessions: `targetSeconds`, `targetPace` (s/km), `text`, `strategy` (`raceDay()`); `targetSeconds` is `null` for beginners and by-feel plans (`text` then says to run by feel).
- From the day after the race `status: 'finished'`, `finish.askResult` until a result is logged (events `raceResultMissing` / `raceResultLogged`), `missedStreak` 0, no proposals. `finish` is also set on race day once the result is logged (`over: false`). Suggest the next plan from `finish.nextPlanFrom`.
- `progress` is the week count for the header: `of` is `null` for rolling plans (`block`, `blockWeek`).

### 14.9 Moves (M13, ui M9)

`moveTargets` lists `allowed` days (`best` first choice), `discouraged` ones with reasons (`keySpacing`: would become an easy run; `hasSession`: that session is dropped; `longSpacing`, `otherWeek`, `afterBreak`) and `blocked` ones (`past`, `ran`, `race`, `tuneUp`, `test`, `beforeRace`, `earlierWeek`, `otherWeek`, `afterPlan`). A move that is blocked when it is materialized leaves the session where it was (note `moveRefused`).

### 14.10 Other

- Adjacent running days: the two-longest-runs rule applies only when a running day lies 3+ days from the long run; instead `longShare.byRuns` caps the long run, and setup warns `adjacentDays`.
- A stored race plan whose `goal.meters` is missing or not one of the four distances never throws: the profile's goal distance is used and the event `goalInvalid` is raised (the store should still reject it).
- On a red day a walk-to-run session becomes an earlier NHS step (two weeks back) or stays with `softened.unchanged` (rest is the better choice); it never becomes a continuous run, and its run does not advance the sequence. Moved or skipped walk-to-run sessions keep the order of the steps.
- An easy run skipped or softened in a week takes easy minutes away: the last hard session of that week becomes easy when the 75 % easy share would not hold (`easyShare`).
- `materialize` caches built sessions by (type, params, context); every returned `Session` is a fresh copy.
- Runs under 2 km (down to 1 km) are planned in weeks too small for 2 km runs.
- Skipped from the review: the step of `band()` edges at the level cuts (ported by design).

### 14.11 Second review: breaks, plausible runs, races (B1, M2, M3, M5)

§14.11–§14.16 win over everything above. One test per finding: `tests/planner-review2.test.js`.

- **Breaks before the plan count.** `generate` and `materialize` see every break whose return lies in the 35 days before `createdAt` (60 days after a break of 29+ days), and an open one. The windows of `breakLadder` (no quality, one quality, no all-out, no tune-up) and the volume / long-run ladder go on over the plan start, so a regenerated plan stands exactly where the old one stood. `meta.breaks` lists them (`returnDate` may lie before the plan). Warning `breakStart` `{ days, n, pct }`.
- A runner who declared their running and then logs nothing is in a break from the day before the plan.
- **The first test after a break** lies `noAllOutDays` after the return (an open break: counted from tomorrow), so possibly after `testWindow`; warning `testAfterBreak` `{ date }`. `status` stays `awaitingTest`, but `next` is the real next session until the test is 7 days away.
- **Declared values** count with a date only (`intake.longestKmAt || intake.at`, `weeklyKmAt || at`), for 30 days. A declared longest run never counts against an open 8–120 day break in the log. `inputs.longestSource`: `'declared' | 'log'`.
- **Plausible runs** (`VeyvoFitness.PLAUSIBLE`, `plausibleRun(run)`, `plausibleRuns(runs)`): 2:10–20:00 /km, at most 100 km, a score ≤ 86 from 1.5 km, and an ordinary run not faster than 0.62 × the runner's median pace. Other runs feed no volume, long run, break end or `doneKm`; they still set the day's status, pain and tests.
- **Races of 15+ km** are no long run: `longestRecent`, `inputs.longestKm` and the 1.10 × cap leave them out (`VeyvoFitness.isLongRace`).
- **Reverse taper** (`PARAMS.raceRecovery`, by distance): marathon 21 days without fast running, weeks at 25 / 45 / 70 / 85 % of the level before, single runs 0 / 40 / 60 / 90 min (until day 2 / 7 / 14 / 21); half 10 days, 75 / 90 %, 0 / 45 / 60 / 100 min (day 1 / 4 / 6 / 8); 8–18 km 6 days, 90 %, 45 min (day 2); shorter 3 days. It follows logged races, all-out runs of 8+ km, unlogged efforts (marathon length, or 1.5 × anything in six weeks and 90+ min), the plan's own tune-ups, and the goal race of the plan before even when its result was never logged (`generate` `previous` → `inputs.raced`). Week reason `afterRaceWeek`; day reasons `afterRace`, note `afterRaceRest`. `Materialized.afterRace`: `null | { date, km, runId, noQualityUntil, until }`. `postRace.firstQualityDate` is 5 / 7 / 10 / 21 days after a 5k / 10k / half / marathon.

### 14.12 Second review: health (M1, M6)

`Materialized.health`: `null | { state, code, since, until, confirm, answers }`, the most serious first. Texts: `planner.health.<code>.title` / `.text`, buttons `planner.health.painCleared` / `.doctorConfirmed`.

| `state` | `code` | Plan | `confirm` |
|---|---|---|---|
| `stop` | `persistentPain` | no sessions (today and 6 days on): 3 painful runs (pain ≥ 4, unknown level, or stopped with pain), 2 severe ones (≥ 7 or stopped), or 5 check-ins with pain, without two pain-free runs since. Show "stop and see a doctor or a physiotherapist" | `painClear` |
| `ill` | `ill` | rest | – |
| `pain` | `pain` | red: an easy run of at most 30 min or rest, until a pain-free run | `painClear` |
| `doctor` | `doctor` | `answers`: the serious "yes" ids. Volume ≤ 75 % of the usual week and 180 min, long run ≤ 60 min, no growth, easy only | `doctor`, or `screening` when the only one is `recentIllness` (answer the questions again when well) |
| `illReturn` | `illReturn` | easy only until `until` | – |
| `painReturn` | `painReturn` | easy runs of at most 45 min until 2 (severe: 3) pain-free runs | – |

- **Stored by the app:** `training.safety.painClearedAt` ("Bolest odezněla": ends `stop` / `pain`, `painReturn` follows) and `training.safety.doctorConfirmedAt` (a doctor approved running; counts when it is on or after `screening.at`; intensity is then `moderate`, all-out work stays out). Pass `safety: training.safety` to `readiness()`.
- **Illness:** every ill day is rest (`m.today` null, note `illRest`, not a missed session). Afterwards easy only for as many days as it took (3–14; 30 min for the first two days, then 40), no all-out effort for twice as long (7–21). Check-ins up to 3 days apart are one illness.
- **Pain-free run:** pain 0, or no pain on a run with any feedback (manual, linked, completion or feel). A bare import counts 7+ days after the pain.
- `Materialized.readiness`: `{ level, reasons }` for today, also on a day without a session. New reason `persistentPain`.
- Fever now (`recentIllness`): the plan starts on the Monday after 8 more days (`startDelayed` `{ date }`), the talk test not before it: `testWindow(today, planStart)`.

### 14.13 Second review: tests (B2, B3)

`Materialized.test` gains `confirm` and `attempt`; `state` gains `attempted`.

| `state` | `confirm` | UI |
|---|---|---|
| `needsConfirm` | `result` | a time trial is logged: the `initial` proposal waits (as before) |
| `needsConfirm` | `run` | a run lies on the test day and may have been the test (`attempt: { runId, date }`, event `testConfirm`): ask "Byl to ten test?". **Yes:** `Store.updateRun(runId, { type: 'test5k', allOut: true, planSessionId: test.sessionId })`, asking for the 5 km distance and time first when the run is not 4.95–5.2 km. **No:** `declineProposal('testRun:' + runId)`; the test then moves at least 14 days on |
| `attempted` | – | a linked test that gives no paces (`problem`); a new day only through the `retest` proposal |

A test day with any unlinked run is never rescheduled by the planner; unanswered for 14 days it becomes `givenUp`. At most **one all-out effort in 14 days**: races, 5 km tests, confirmed all-out runs and attempts keep every test (also re-tests, `testDayOptions`, `testAdvice` reason `recentHard`) 14 days away. Two days before any all-out test are easy (`beforeTest`); a test the day after a logged hard run, after illness or with pain moves on. Yellow readiness postpones an all-out test on every day, the pre-week included (note `testPostponed`). A week too small for the all-out session holds a talk test (`testTooLong`, `test.kind: 'talkTest'`).

### 14.14 Second review: what was really run (B4)

- A session linked to a run of another day (within 7 days, since the plan was made) is done: `day.session.doneOn` (the date), `day.status` `done` / `partial`, the run in `day.runIds`. It is never `today`, `next`, missed, projected or part of a spacing rule on its planned day.
- Logged hard runs (type tempo / intervals / race / test5k, effort ≥ 8, all-out) make the next day easy (`keySpacing`).
- A long run on top of a similar one of the last two days becomes an easy run (`recentLong`).
- Several light weeks in a row lower the next start: `lightFloor` 0.75 of the best recent week (0.9.1), 0.15 less for each further light week, at least 0.40 (`weeklyGrowth.lightFloorStep`, `lightFloorMin`).
- Over 110 % of the week's target the rest is trimmed: easy runs first, then the fast one, then the long run (reason or note `weekDone`). Trimmed days are rest, not missed.

### 14.15 Second review: plan quality (M7–M11, minors)

- **Paces:** the easy range starts at least 15 s/km slower than marathon pace and is at least 25 s/km wide.
- **Growth (`PARAMS.hardGrowth`):** marathon- and half-pace work of a session ≤ 1.4 / 1.5 × the longest one done in 42 days (first 8 / 5 km), the week's hard minutes ≤ 1.4 × the best of five weeks + 8 (at least 32 min or 12 % of the week), fast sessions ≤ 22 km. Reason `hardGrowth`.
- **Tune-up week = recovery week:** none directly before it, and the cadence starts again after it.
- **Habit (`inputs.habit: { weeklyKm, longKm }`, only from the log):** the long run already run every week is kept (150 min, half 28 km), easy runs up to 95 min when the logged volume needs them. `meta.easyMaxMinutes`.
- **Errors of `generate`:** `minDays` `{ goal, need, n, days, alternatives }` (marathon 3 running days, half 2), `ageMin` `{ min, n, age }` (a known birth year under 18; unknown is fine), `doctorFirst` `{ answers, alternatives }`. `raceUnsafe` gains `reason`: `'longRun' | 'weeks'`, one decimal (never "about 5 and at least 5"), and checks what the capped weeks really reach. All `alternatives` respect the running days.
- **Small weeks:** easy runs of at least 3 km / 18 min from 12 km a week on, fewer runs below; no fast session with under 5 min of work (repetitions 3.5). The 60 h rule for the two longest runs holds when the second one takes 45+ min.
- **Race reasons:** `raceNotReady` below the `raceShareMin` share, `raceTough` `{ km }` below 62 %.
- `validatePlan` checks today and later: past weeks, sessions done elsewhere and weeks with days taken out are history, never an alarm.

### 14.16 Second review: simulations

- `tests/fixtures/messy-sim.js`: runners from a seed with a history, a goal and bad habits (unlinked and duplicate imports, sessions a day early or late, double runs, edits, deletions, illness, pain, breaks, races, new plans), lived day by day through the real Store. Its oracles read only the log and the session shown; a `blocker` finding fails. `tests/planner-sim-d.test.js` runs every kind of runner; the big run is manual: `VEYVO_SIM_SEEDS=200 node --test tests/planner-sim-d.test.js` (also `VEYVO_SIM_FROM`, `VEYVO_SIM_DAYS`).
- `tests/fixtures/plan-sim.js` (parts a–c) asks the engine again on Mondays, days with a session, and whenever anything but the planned run changed.
- New API: `doctorState(safety)`, `raceEfforts(runs, raced?)`, `habitLong(runs, today)`; `generate` accepts `recoveryLogs` and `dismissed` (`training.dismissed`), both optional; a run on a test day of the plan before is remembered (`inputs.attempted`). The app passes `recoveryLogs`, `dismissed` and, without a plan, the last history entry as `previous` (its goal race only when that plan was not given up more than 14 days before the race; its `test` for `attempted`).
- Under `health.state` `stop` `next` is `null`; after any "yes" (`screeningYes`, also one a doctor confirmed) `session.race` has no target time or pace (run by feel).
- `checkTestDate` uses `testWindow(today, plan.startDate)`; a day behind it is accepted when it is the planner's own pick. Plan setup then shows that day as fixed (`firstTest().fixedDate`), offers only days the planner keeps (`testDays` `accepts`), and with a delayed start the days of that window.

### 14.17 Third round: severe pain, test attempts, honest targets
An answer "not run, move it" for a stored all-out test also keeps automatic all-out tests away for 14 days once the plan no longer waits for that test: the moved one may have been run and not synced yet. A 5 km test logged without its warm-up is a complete session, not a shortened one.

- **Severe pain** (level ≥ 7, or a run stopped with pain): `painStateOn` stage `rest`, three days without a session (note `painRest`, `health` `{ state: 'pain', code: 'painSevere', until, confirm: null }`, readiness red `runPain`), whatever the runner answers; then easy only as before. Severe pain again on the day of `painClearedAt` (with painful runs before it) or within 7 days after it: `stop` / `persistentPain` until it is cleared again, two pain-free runs, or 21 days. The three painful runs that stop the plan are counted back from the last report. App and Home offer nothing for such a day (`restToday`).
- **After a painful spell** (from `painClearedAt`, else the first pain-free run): at most one fast session in ten days (reason `recentPain`), no all-out test, no tune-up.
- **Test attempts** (`inputs.attempted`): `generate` keeps the newest date under 14 days old of: what the plan before remembered, every day on which the plan before *showed* an all-out test and something was run (re-materialized as of that morning), runs the runner was asked about (`testRun:<id>`, **also after "no"**), a test day that is today or not answered yet (its run may still come in), an archived plan's test day, and `previous.attempted`. **`recentAttempt({ plan, runs, training, profile, assessment, recoveryLogs, today })`** (date or null) computes it for `generate`, `applyProposal({ ..., attempted })`, plan edits in Settings and archiving (`app.plan.recentAttempt()`); automatic re-tests look at the days an all-out test was shown as well. `Store.archivePlan(state, { today, attempted })` keeps it in the history entry (`attempted`). In a plan the same days keep every all-out test 14 days away.
- **What a test day was:** a talk test that was shown and run is done (linked as an easy run of 15+ minutes; unlinked: the session shown that morning), it is never judged again as an all-out test. The run offered as "Byl to ten test?" is the fastest 4.95–5.2 km one of the day, else the fastest of 2.5+ km.
- **`test.confirm: 'missed'`** (`state: 'needsConfirm'`, `missed: 'YYYY-MM-DD'`, `date: null`, event and note `testMissed`): the test day passed without a run, which may still come in (a late Strava / Apple Health sync, or logged by hand later). Ask "Proběhl test?": **yes** opens the run dialog (type `test5k`, `planSessionId`), **no** is `declineProposal('testMissed:' + date)` (`app.plan.testMissed`), the new day lies after the answer. Unanswered for 14 days: `givenUp`. A late run turns it into the `run` question. Nothing moves an all-out test by itself any more except readiness, illness, pain, a break, a race or a hard run before it.
- **Week target:** `week.targetKm` is what the sessions really sum to when days off or short runs (race, illness, pain) take the week down: reason `afterRaceWeek` or `weekLimited` with that `target`; `week.sizeKm` is the volume it was sized from (caps, growth).
- `raceNotReady` / `raceTough` look at logged and planned runs; a declared longest run counts for 14 days only.
- **Walk-to-run:** 20+ continuous minutes need 8 runs in 35 days (`breakLadder.walkRuns`); with fewer the last lighter steps come again (reason `lowFrequency`).
- **Marathon:** three key days (two fast ones and a long run with race pace) only while at most 20 % of the week's minutes are hard (`PARAMS.keyDays`); else the last fast session becomes easy (`hardGrowth`).
- **From the simulations:** a lonely run between two breaks is no level (the first break's return level counts); a return in the two weeks before a plan starts with the ladder, not with those days; a tune-up week without its race keeps a normal long run; `longShare.smallKm` 6.5 km: small weeks spread over many days keep their long run; a session moved over a break is cut to the ladder; no test of any kind within 14 days of an attempt or of an unanswered test day.

### 14.18 Texts on the phone screens (0.9.2 UX review)

- **Goal card (Home).** While there is no timed 5 km yet and `testAdvice.reasons` holds `planTest`, the card points to the plan's own test ("Výchozí čas změříš testem naplno, který máš v plánu dnes." / for a talk test "Tvůj plán má … vlastní test.", `needsConfirm`: "Výsledek potvrdíš v plánu.") with "Otevřít plán", never "Teď na něj není vhodná chvíle" next to a test the plan schedules. The fitness chip "Blok n, další test …" skips a test day that has a run, whose session was done on another day (`doneOn`), or whose test the plan already counts (`test.state` `done` / `needsConfirm` for that `sessionId`). A Kondice goal is labelled "Kondice · test na 5 km", not "5 km · bez cílového času".
- **Next card (Home).** Under the purpose of a plan session one target line: the first paced active step ("Úseky 3:59–4:04 /km" inside a repeat, else "Tempo …"), and for easy and long runs the planner's easy zone and the heart-rate cap of the step ("Tempo 5:53–6:18 /km · Tep do 150 tep/min"), the same numbers as the description and the watch. Tests, races and run-walk sessions get none.
- **Week strips (Home, Plan).** A past running day without a run is "Bez záznamu" / "Not logged" only from the earlier of the first logged run and `plan.createdAt` on; before that it is a plain running day (still tappable to backfill).
- **Library pace captions.** `paceBasis` returns `diff: { lo, hi }`, the difference between the session's own range and the pace it starts from, and the caption is written from it ("o 28–32 s/km rychleji"), so it cannot drift from the numbers again. Paces from an accepted fitness score (`basis.source: 'fitness'`) start from that score's 5 km time ("z tvé formy (5 km za 20:45)"), never from the goal.
- **Run result.** A structured run (type `intervals` / `tempo`, or linked to a `quality` plan session) is compared only with an earlier run of the same plan session (type and name); without one the card says so instead of comparing average paces of different workouts. Easy runs are never compared with structured ones.
- **No developer wording in user texts:** no formulas, paper citations or a second week number in the Kondice header ("Kondice · blok 2"; the week number is the rolling chip). The run form names the plan session it was prefilled from ("Kopce 6× 200 m · 7,9 km") and never repeats a distance the name already says ("test 5 km").
