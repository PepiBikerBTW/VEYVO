# VEYVO 0.4 architecture

One web core (`src/`) runs in three shells:

- **Windows desktop**: Electron (`electron/main.js` + `electron/preload.js`) loads `src/index.html` from disk. `electron/updater.js` runs the update schedule around electron-updater (see [Self-update](#self-update-github-channel)).
- **Android**: Capacitor (`mobile/`) copies `src/` + `assets/` into `mobile/www` (`npm run sync` in `mobile/`) and wraps it in a WebView. The `github` product flavor adds one Java plugin of its own, `VeyvoUpdater` (see [Self-update](#self-update-github-channel)).
- **iPhone**: the same Capacitor project (`mobile/ios`, `npm run sync:ios`, App Store channel) plus two Swift plugins of its own: `VeyvoWorkoutKit` (Apple Watch through WorkoutKit) and `VeyvoHealth` (Apple Health import, read only). See [`ios-release.md`](ios-release.md#native-features).

There is no bundler. Every file in `src/` is a **classic script** loaded by `<script src>` (the CSP is `script-src 'self'`, and ES modules over `file://` are unreliable in Electron). Shared logic uses the UMD pattern so Node tests can `require()` the same file:

```js
(function (root) {
  const Format = root.VeyvoFormat || (typeof require === 'function' ? require('./format.js') : null);
  // ...pure code...
  const api = { /* exports */ };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.VeyvoRuns = api;
})(globalThis);
```

Rules for `src/core/**`: pure functions, no DOM access, no `Date.now()` hidden inside calculations (pass `today` as `'YYYY-MM-DD'`), no network. Each core module has a `tests/<name>.test.js` run by `npm test` (`node --test "tests/*.test.js"`).

## Files and global names

| File | Global | Purpose |
|---|---|---|
| `src/build-info.js` | `VEYVO_BUILD` | Build channel `{ channel: 'github' }`, rewritten by `mobile/scripts/sync-web.mjs` for store builds (see [Build channels](#build-channels)); loaded first |
| `src/vendor/workoutkit.js` | `VeyvoWorkoutKit` | Vendored `@bibixx/workoutkit` 0.2.0 (MIT) – Apple `.workout` encoder |
| `src/core/format.js` | `VeyvoFormat` | Locale-aware dates, durations, pace, distance, plurals, relative days |
| `src/core/i18n.js` | `VeyvoI18n` | `register(ns, {cs, en})`, `t(key, params)`, `setLocale`, `apply(root)` for `[data-i18n]` |
| `src/core/runs-model.js` | `VeyvoRuns` | Run types, records, best efforts, weekly totals, goal progress, derived milestones/notes, week strip, Strava dedupe |
| `src/core/store.js` | `VeyvoStore` | State schema v3, migrations from v2 and legacy state, safe load/save, backup export/import, the plan-engine edit helpers |
| `src/core/workouts.js` | `VeyvoWorkouts` | Structured workout model, validation, session library, plan → workout, printable text |
| `src/core/fitness.js` | `VeyvoFitness` | 0.6: current-fitness maths – "skóre kondice" (Daniels–Gilbert), the universal race-time model with 50 %/80 % ranges, anchor candidates, weekly volume, HRmax/LTHR, pace and HR zones, readiness signals, frozen prediction records. Needs `VeyvoRuns` (throws at load without it). Contract: [`plan-engine.md`](plan-engine.md) §2–§3 |
| `src/core/planner.js` | `VeyvoPlanner` | 0.6: the plan generator – stored plan skeleton (`generate`), daily sessions as valid workouts (`materialize`), readiness, adaptation, pace proposals, race day, `validatePlan`. Needs `VeyvoRuns`, `VeyvoWorkouts`, `VeyvoFitness`. Contract: [`plan-engine.md`](plan-engine.md) §4–§6, §9 |
| `src/core/export/fit.js` | `VeyvoFit` | Own FIT workout encoder (Garmin, also opened by WatchFit on iPhone) |
| `src/core/export/apple.js` | `VeyvoApple` | Workout → Apple `.workout` bytes via `VeyvoWorkoutKit` |
| `src/core/export/zwo.js` | `VeyvoZwo` | Workout → Zwift/TrainingPeaks `.zwo` XML (run) |
| `src/core/export/intervals.js` | `VeyvoIntervals` | Workout → intervals.icu workout text + `events/bulk` payload; API calls go through `VeyvoPlatform.http` |
| `src/platform.js` | `VeyvoPlatform` | Desktop/Android/iOS/web adapter (files, sharing, http, secrets, backups, updates, Strava, Garmin drive copy, Apple Watch, Apple Health). Updates: the Windows updater over IPC, and on Android the GitHub release check plus the bridge to the native `VeyvoUpdater` plugin; `util` holds the check schedule (`UPDATE_TIMING`, `nextUpdateDelay`, `updateDue`) |
| `src/core/account.js` | `VeyvoAccount` | 0.7: the optional account – key derivation, end-to-end encryption of backups and the API client, pure (WebCrypto and http are injected). `VeyvoAccount.SERVER` is the server's only address. Contract: [`accounts.md`](accounts.md) |
| `src/training-context.js` | `VeyvoTraining` | Existing next-run rule engine (keep API; accept new run type codes) |
| `src/nutrition-context.js` | `VeyvoNutrition` | Před během content (cs + en), timeline and fuel rules; storage key `veyvo-pre-run-v1` |
| `src/ui/**` | `VeyvoUI.*` | UI runtime (`dom`, `fmt`, `icons`, `motion`, `charts`, `app`) and page modules — contract in [`docs/ui-architecture.md`](ui-architecture.md). 0.6 adds `app.plan.*` and the dialog `planSetup` (`src/ui/plan-setup.js`, helpers on `VeyvoUI.planSetup`; [`plan-engine.md`](plan-engine.md) §7.5–§7.6) |

The Garmin FIT SDK (`@garmin/fitsdk`) is a **devDependency used only by tests** to decode our files. Its licence forbids redistributing the SDK source, so it must never be copied into `src/`.

## State schema v3 (0.6.0)

0.6.0 stores `schemaVersion: 3`. The full schema and its field rules are in [`plan-engine.md` §7](plan-engine.md#7-state-schema-v3); v3 is v2 (below) plus:

- **`profile`**: `goalType: 'race' | 'fitness'` (`'fitness'` = "Kondice", no race distance), `raceDate: 'YYYY-MM-DD' | null`, `birthYear: integer | null` (only the Tanaka max-HR fallback, never in predictions).
- **`Run`** (all optional; absent means unknown): `feel: 'easier' | 'asPlanned' | 'harder'`, `completion: 'full' | 'partial' | 'stopped'`, `pain: { area: 'knee' | 'groin' | 'calf' | 'foot' | 'other', level: 0..10 | null }`, `course: 'fast' | 'normal' | 'hard' | 'very'`, `allOut: boolean`, `planSessionId: 'plan-YYYY-MM-DD'` (each also `null`). Manual runs may carry `averageHeartrate` / `maxHeartrate`.
- **`recoveryLogs[]`**: the readiness fields `readiness: 1..5`, `ill: boolean`, `pain: boolean`, `restingHr: 30..120` (bpm). A normalized v3 log always has all nine keys (`null` when unknown).
- **`training`** (new subtree, `VeyvoStore.DEFAULT_TRAINING()`):

  ```js
  training: {
    intake: { level: null, weeklyKm: null, longestKm: null, weeklyHours: null, injury: null, at: null },
    safety: { screening: null /* { version: 1, at, answers: [bool × 7], cleared } */, firstMarathonAdvice: null },
    plan: null,          // the active plan skeleton (VeyvoPlanner.generate), <= 60 weeks
    history: [],         // archived / finished plans, <= 20
    fitness: [],         // accepted "skóre kondice" entries (paces come from the last one), <= 100
    dismissed: [],       // declined proposal keys, <= 200
    overrides: [],       // per-day skip / move / shorten / easy / rest / keepVolume, <= 500
    predictions: []      // race predictions frozen 7 days before the race, with their results, <= 200
  }
  ```

  Everything else (assessment, zones, weekly targets, sessions, proposals, readiness, accuracy) is derived on each render and never stored.

**v2 → v3** only adds: `goalType: 'race'`, `raceDate: null`, `birthYear: null`, the four readiness fields (`null`) on every recovery log and the default `training`. Nothing of a v2 state is changed or dropped. On the first 0.6 load the untouched v2 string stays under `veyvo-state-backup-v2`.

**Raw copies next to the state.** `veyvo-state-backup-v1…v3` (with `-2` second copies) and `veyvo-state-corrupt-<time>` hold the untouched string of an older, newer or unreadable state and can contain runs and health answers. "Smazat všechna data" removes them too (`VeyvoStore.takeRawCopies`; its Undo puts them back with `putRawCopies`). A full storage drops the spare ones first (`save`).

**Plan edits.** `VeyvoStore.updatePlan(state, plan, { today })` saves a changed version of the active plan in place (accepted plan proposals; `profile.days` follows, one undo token). `startPlan` drops the overrides of days ahead that belong to the plan it replaces. `training.fitness[]` entries keep `fromMeters` and `weeklyKm`, the basis their paces were confirmed with.

**Backups** (`VeyvoStore.exportBackup`) are `{ app: 'VEYVO', kind: 'backup', schemaVersion: 3, appVersion, exportedAt, state, nutrition, legacy? }` and include the training plan. 0.6 reads backups v1–v3. **0.5.0 and older refuse a v3 backup** with `schema-newer` ("Záloha je z novější verze VEYVO. Nejdřív aktualizuj aplikaci."). If 0.5.0 opens a v3 `veyvo-state` (a downgrade), it reports `schema-newer`, keeps the untouched v3 string under `veyvo-state-backup-v3` and works with the part of the state v2 understands (the training subtree is then only in that raw copy). A merge import combines the training subtrees with `mergeTraining` (the current plan, intake and screening win; history, predictions, fitness entries, overrides and declined proposals are unions).

## State schema v2 (`localStorage['veyvo-state']`, 0.4–0.5)

The storage key stays `veyvo-state` so existing desktop data is migrated, not lost. Nutrition keeps its own key `veyvo-pre-run-v1`.

```js
{
  schemaVersion: 2,
  profile: { name: '', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: false },
  // days: 0 = Monday … 6 = Sunday (same convention as VeyvoTraining). Legacy [1,6] = Tuesday + Sunday.
  runHistory: [Run],
  recoveryLogs: [{ date: 'YYYY-MM-DD', sleepHours, fatigue /*1-10*/, soreness /*0-10*/, note }],
  legacyMilestones: [{ date, label }],          // old state.milestones, read-only
  ignoredStravaIds: ['123', …],                 // Strava activities the runner deleted: never re-imported
  ignoredHealthIds: ['6F1C…-…', …],             // Apple Health workout UUIDs the runner deleted: never re-imported
  plannedWorkouts: [{ date, templateId }],      // one library session per date (VeyvoWorkouts.LIBRARY_IDS)
  exportLog: [{ at: ISO, workoutId, format }],  // newest 50 exports ('fit' | 'apple' | 'zwo' | 'intervals' | …)
  theme: 'dark' | 'light',
  language: 'cs' | 'en',
  strava: { connected: false, lastSync: null, lastError: null },
  intervals: { enabled: false, lastPush: null, lastError: null }, // API key lives in VeyvoPlatform.secrets
  health: { enabled: false, lastImport: null, lastError: null },  // Apple Health import (iPhone); enabled after the first import
  ui: { lastSeenVersion: null }
}

Run = {
  id: string,                    // 'm-<timestamp>' manual, 'strava-<id>' Strava, 'health-<UUID>' Apple Health
  source: 'manual' | 'strava' | 'health',
  date: 'YYYY-MM-DD',            // local calendar date of the run
  startTime: 'HH:MM' | null,
  type: 'run' | 'easy' | 'long' | 'tempo' | 'intervals' | 'test5k' | 'race',
  distance: number,              // km
  movingSeconds: number,
  effort: 1..10 | null,
  note: string,
  name?: string, stravaActivityId?: string, stravaMovingSeconds?: number,
  averageHeartrate?: number | null, elevationGain?: number | null,
  healthId?: string,             // HKWorkout UUID (upper case); also on a manual/Strava run that absorbed its Health copy
  maxHeartrate?: number, sourceName?: string   // Health: the app that wrote the workout ('Cvičení', 'Garmin Connect')
}
```

Run ids are never an `Object.prototype` name (`constructor`, `toString`, `__proto__`, …): such ids become `m-<id>`. 0.3.4 shared-chat runs (`source: 'chatgpt'`, `T12:00:00`) migrate as manual runs without a start time and with `importedFrom: 'chatgpt'`. Legacy `stravaActivityIds` without a run (wiped in 0.3) become `ignoredStravaIds`. Top-level 0.3 keys that v2 drops (`chatHistory`, `weekReviews`, …) stay in `veyvo-state-backup-v1` and travel in backups as `legacy`.

Manual + Strava twins (same date, |Δkm| < 0.15, |Δs| < 90) become one record: Strava gives id, name, heart rate, elevation and start time; the **manual entry's distance and moving time win** (owner decision 2026-11-27: the typed time is authoritative) and Strava's time is kept as `stravaMovingSeconds`. Deleting a Strava run adds its id to `ignoredStravaIds` (`VeyvoStore.deleteRun`); `VeyvoStore.importStravaRuns(state, runs)` skips those ids, and `applyBackup(…, { mode: 'merge' })` does not bring them back either.

Apple Health (`VeyvoStore.importHealthRuns(state, rows, { at })`, rows from `VeyvoPlatform.health.importRuns`): a run is matched by its Health workout id, then by the duplicate rule. A Health copy never overrides a manual or Strava record: it only fills its blanks (start time, heart rate, the writing app, the workout id). Two Health workouts with different ids are one run only when they started at most 10 minutes apart (two apps wrote the same run). Rows without a distance are skipped. Deleting a run with a `healthId` adds it to `ignoredHealthIds`. The first import reads 90 days, later ones start 7 days before `health.lastImport` (`VeyvoStore.healthImportSince`).

Where a heart rate came from decides whether limits built on it may leave the device (`VeyvoRuns.heartRateSource`). On a run with a `healthId` every value is Apple Health's unless `hrOwn` lists the field. `updateRun` adds it there only when the typed value differs from the stored one by more than rounding (forms show whole beats), and not where a Health value had been emptied before; the run form sends a heart rate only when its input changed. A run with traces of Apple Health but no usable workout id gets `hrUnsure` and counts as Health.

One run recorded twice (`VeyvoRuns.duplicateRuns` / `countedRuns`): the store merges imports only by the narrow rule above, because a merge cannot be told apart later. Anything looser keeps **both records** and counts one: recordings whose times overlap (also two Strava ids), and a typed run next to an import of the same day within max(0.15 km, 3 %) and max(90 s, 3 %). Two typed runs always count. Feedback logged on the record that does not count (pain, effort, plan session, …) is read with the one that does. The run detail says so and offers "Je to jiný běh, počítat oba" (`run.separate`), with Undo.

`training.intake.weeklyKm` / `longestKm` carry the day they were true (`weeklyKmAt` / `longestKmAt`, absent = `at`). `VeyvoStore.freshIntake` takes out what is over 30 days old before a plan is made, and plan setup asks for it again. `training.safety.painClearedAt` / `doctorConfirmedAt` (`confirmSafety`) are the runner's confirmations; other screening answers take the doctor's back.

Legacy → v2 migration: Czech type labels map to codes (`Běh`→`run`, `Lehký běh`→`easy`, `Dlouhý běh`→`long`, `Tempo`→`tempo`, `Intervaly`→`intervals`, `Test 5 km`→`test5k`, `Závod`→`race`). `date` values like `2026-11-24T00:00:00` or Strava `2026-11-24T19:30:00Z` (local time with a fake Z) become `date: '2026-11-24'` and `startTime: '19:30'` by string slicing, never by `new Date()`. `time` strings are dropped once `movingSeconds` is known. `stravaActivityIds` is derived from `runHistory`. The old line that forced `profile.days = [1,6]` on every launch is gone.

## Workout model (`VeyvoWorkouts`)

```js
Workout = {
  id: string, name: string /* ≤ 40 chars; Garmin shows 15 */, sport: 'running',
  date?: 'YYYY-MM-DD', description?: string, source: 'plan' | 'library' | 'custom',
  steps: Array<Step | Repeat>
}
Step = {
  kind: 'step',
  intensity: 'warmup' | 'active' | 'recovery' | 'rest' | 'cooldown',
  duration: { type: 'time', seconds } | { type: 'distance', meters } | { type: 'open' },
  target: { type: 'open' } | { type: 'pace', fastSecPerKm, slowSecPerKm } | { type: 'hr', lowBpm, highBpm },
  label?: string
}
Repeat = { kind: 'repeat', count: 1..99, steps: Step[] }   // one level only
```

Validation: at most 50 FIT steps after flattening (each repeat counts as one extra step), repeat count 1–99, pace fast < slow, all numbers finite.

## Platform adapter (`VeyvoPlatform`)

```js
VeyvoPlatform = {
  kind: 'desktop' | 'android' | 'ios' | 'web',
  build: { channel: 'github' | 'play' | 'appstore', store: boolean },          // window.VEYVO_BUILD (src/build-info.js)
  version(): Promise<string>,
  saveFile({ name, mime, data /* Uint8Array | string */ }): Promise<{ saved, path?, shared? }>,
  openExternal(url): Promise<void>,
  http({ url, method, headers, body }): Promise<{ status, ok, text, json }>,  // intervals.icu, api.veyvo.app (account); + api.github.com in 'github' only; 15 s, an account backup 60 s
  secrets: { get(name), set(name, value), remove(name) },                      // desktop: safeStorage
  backup: { snapshot(json, { kind? }): Promise<{ path }>, list(), read(name) }, // daily 'veyvo-YYYY-MM-DD.json' (keep 14); kind 'replace' | 'wipe' | 'merge': safety copy 'veyvo-YYYY-MM-DD-HHMMSS-before-<kind>.json' (keep 10, of 'merge' 3)
  updates: {                                                                   // see Self-update below
    supported,
    check({ manual }?): Promise<CheckInfo>,         // never rejects; Android: the release info (+ error), desktop: { pending: true }
    install(): Promise<void>,                       // the next step: download a version found with auto off, or install a ready one
    state(): Promise<{ auto, mode, install, silentCapable, status }>,   // never rejects
    //   mode: 'desktop' | 'portable' | 'development' | 'native' | 'browser' | 'none'
    //   install: 'restart' | 'silent' | 'needs-permission' | 'confirm' | null
    setAuto(enabled: boolean): Promise<{ auto }>,   // per device; a non-boolean rejects invalid_request
    allowInstalls(): Promise<{ granted }>,          // Android native: the one-time "Install unknown apps" grant; else { granted: false }
    setBusy(busy): void,                            // Android native: a dialog holds unsaved input, so no background install
    onStatus(cb) -> unsubscribe
  },
  strava: { supported, status(), connect(secret), sync(), disconnect(), onEvent(cb) },
  garmin: { supported, findDrives(): Promise<[{ root, label }]>, copy({ name, data, root }) },
  watch: { supported, canSchedule, check(), preview(workout, { indoor, locale }), schedule(workout, 'YYYY-MM-DD', opts), listScheduled(), clearScheduled() }, // iOS 17+: WorkoutKit
  health: { supported, isAvailable(), requestAuthorization(), importRuns({ since }) },  // iOS: HealthKit, read only
  setTitleBarTheme({ color, symbolColor }): void                                // desktop: title bar overlay; Android: SystemBars style
}
```

Desktop implements it over `window.veyvo` (preload IPC). Android and iOS use `window.Capacitor.Plugins` (Filesystem, Share, Preferences, Browser, App, CapacitorHttp). The Android `github` flavor adds `VeyvoUpdater` (the app's own updater, see [Self-update](#self-update-github-channel)); the `play` flavor does not have it. iOS adds `VeyvoWorkoutKit` and `VeyvoHealth` and never has an updater. `watch` and `health` exist on every adapter with `supported: false` outside iOS. Web (tests/screenshots) uses safe fallbacks (download via `<a download>`, no secrets).

On Android, `secrets` are Capacitor Preferences (SharedPreferences `CapacitorStorage.xml`, not encrypted). Auto Backup stays on for app data, but `res/xml/backup_rules.xml` (Android 6–11) and `res/xml/data_extraction_rules.xml` (Android 12+, cloud backup) exclude that file, so the intervals.icu API key and the account's session never reach the user's Google backup (`tests/mobile-sync.test.js`).

## Build channels

One source tree ships through several channels. `src/build-info.js` (the first script in `index.html`) sets `globalThis.VEYVO_BUILD = { channel }`; code reads it through `VeyvoPlatform.build` / `VeyvoUI.app.build` (`{ channel, store }`), and any unknown value counts as `github`.

| Channel | Ships as | Built with (in `mobile/`) |
|---|---|---|
| `github` | Windows app (electron-updater) and the Android APK on GitHub releases (Android flavor `github`, with the `VeyvoUpdater` plugin) | `npm run build:github:apk` (same as `build:release`, `gradlew assembleGithubRelease`); the committed `src/build-info.js` |
| `play` | Google Play app bundle (AAB, Android flavor `play`: INTERNET only, no updater) | `npm run build:play:aab` (`sync-web.mjs --channel play`, `cap sync android`, `gradlew bundlePlayRelease`) |
| `appstore` | Apple App Store (iOS) | `npm run sync:ios`, see [`ios-release.md`](ios-release.md) |

`mobile/scripts/sync-web.mjs --channel <c>` (or `VEYVO_CHANNEL=<c>`; default `github`) copies `src/` and `assets/` into `mobile/www`. For a store channel it also:
- rewrites `www/src/build-info.js` to that channel;
- deletes every block between the lines `// #if-channel github` and `// #end-channel` from the copied JS. `src/platform.js` wraps the whole GitHub updater (release URLs, `releaseInfo`, the Android update check, `api.github.com` in the http allowlist) this way, so a store binary does not even contain it. The same code also checks the channel at run time, so the unstripped source behaves the same in tests;
- fails when the copy still contains anything in `STORE_FORBIDDEN` (`api.github.com`, `releases/latest`, `.apk`, `VeyvoUpdater`), or when `index.html` does not load `build-info.js` first. The name `VeyvoUpdater` appears in web code only inside `#if-channel github` blocks of `src/platform.js`.

The Android flavor must match the synced channel. `mobile/android/app/build.gradle` registers `checkVeyvoWebChannel<Flavor>` before `merge<Flavor>{Debug,Release}Assets`. It reads the channel from the copied `build-info.js` and stops the build with the command to run (`npm run sync` or `npm run sync:play`) when it differs. So a Play bundle cannot carry the GitHub web code, and a bare `assembleDebug` (both flavors) fails on purpose.

`mobile/scripts/check-android-build.sh <github-apk|play-apk|play-aab> <file> [--release] [--pin <file>]` checks the built artifact itself (aapt2, apksigner, the dex and the bundled JS):

| Kind | Checks |
|---|---|
| `github-apk` | INTERNET and both installer permissions, package `com.veyvo.coach`, `github` web assets, the updater plugin class in the dex. `--release`: no trace of the debug test feed (`127.0.0.1:8787`). `--pin`: exactly one signer, whose certificate SHA-256 equals the pin file. |
| `play-apk` | no installer permission, no `com/veyvo/coach/update/` class, `play` web assets without the GitHub updater |
| `play-aab` | the same rules on `base/manifest`, `base/dex` and `base/assets`, with INTERNET as a positive control |

CI (`.github/workflows/ci.yml`, job `android-build`) builds `assembleGithubDebug` with the JVM tests, checks it, confirms that `assemblePlayDebug` on a github sync fails with the guard message, then builds and checks the unsigned `bundlePlayRelease`.

What a store build (`store: true`) changes, all covered by `tests/build-channel.test.js`:
- **Updates:** `VeyvoPlatform.updates.supported === false` on every adapter, and Settings has no Aktualizace section (`VeyvoUI.settings.sectionsFor`). Google Play's Device and Network Abuse policy allows updates only through Play.
- **Network:** the http allowlist is `intervals.icu` and the account server `api.veyvo.app` (`util.httpHostsFor`); `github` adds `api.github.com`.
- **Strava:** not shown anywhere, not even the "Strava zatím jen ve Windows verzi" note (`VeyvoUI.settings.connectionsFor`).
- **Wording:** no text about the Windows app, APK files or GitHub. Texts that name them have a `…Store` variant or sit in a part a store build does not render; the test lists each one (`NOT_IN_STORE`), so a new one fails until it is handled.
- **Garmin on Android:** the workout sheet's Garmin card steers to intervals.icu ("Garmin bez kabelu"), because Garmin Connect cannot import workout files; the `.fit` file stays behind "Pro pokročilé: USB z počítače" (`VeyvoUI.workoutSheet.garminViaIntervals`).

Every channel shows the health notice ("VEYVO není zdravotnický prostředek…") in Settings › O aplikaci and on the first onboarding step, plus the privacy policy link `https://pepibikerbtw.github.io/VEYVO/privacy/` (`VeyvoUI.settings.PRIVACY_URL`, opened with `VeyvoPlatform.openExternal`).

**Android versionCode** (`mobile/android/app/build.gradle`): `major × 1000000 + minor × 10000 + patch × 100 + VEYVO_BUILD_NUMBER` (0–99, default 0), so 0.4.1 is 40100. Play burns a versionCode on every upload, test tracks included: a second upload of the same version is built with `VEYVO_BUILD_NUMBER=1`, `2`, …. The old scheme gave 0.4.0 the code 400, so APKs installed from GitHub still update. The tag workflow (`.github/workflows/release.yml`, job `play-bundle`) builds the signed `play` AAB when the keystore secrets exist and keeps it as a workflow artifact, never on the public release. The release steps are in [`releasing.md`](releasing.md).

## Accounts (0.7)

An optional account keeps an end-to-end encrypted backup on the publisher's own server (`server/`, Node and SQLite, not part of the app). The state schema and the backup format are unchanged: the content is `VeyvoStore.exportBackup`. Other devices' changes come in through `VeyvoStore.mergeThreeWay` (with `mergeDigest` of the common content). Nothing about the account is in the state; the session is in `VeyvoPlatform.secrets['veyvo-account']`, the bookkeeping in `localStorage['veyvo-account-meta']`. Protocol, engine rules, what the server stores, operations and restore: [`accounts.md`](accounts.md).

## Self-update (`github` channel)

Store builds have no updater (see above). In the `github` channel the Windows app and the Android APK look for a new release and install it. The UI side (statuses, toasts, Settings) is in [`ui-architecture.md` §9](ui-architecture.md#9-platform-wiring-inside-the-runtime).

**Schedule** (`VeyvoPlatform.util.UPDATE_TIMING`, `nextUpdateDelay`, `updateDue`): every 4 h ± 10 min; after failed checks 15, 30, 60 and 120 min; 20 min while a new release is still being published (`newer` on Android, `not_published` on Windows); at least 1 h after a rate limit.
- Windows (`electron/updater.js`): the first check runs 5 s after the page loaded, then a `setTimeout` chain. After sleep it checks 30 s after `resume` when the last check is over 1 h old. No timer runs while an update is ready.
- Android (`src/ui/app.js`): a check runs at launch, on return to the app (`visibilitychange`, window `focus`, `App` `appStateChange`) and every 30 min in the foreground, each time only when `localStorage['veyvo-update-next']` is due. A manual check (Settings) always runs.

**Automatic updates switch** (Settings › Aktualizace): per device, stored natively (Windows `userData/updater-state.json`, Android `no_backup/veyvo-updater/state.json`), on by default. When it is off, checks continue and VEYVO announces a new version, but nothing downloads or installs without a tap.

### Windows

`electron/updater.js` wraps electron-updater and gets every Electron and timer API injected (`tests/updater-main.test.js`). It reads `latest.yml` from the GitHub release, with prereleases off.
- Auto on: the update downloads in the background and installs when VEYVO closes, or at once with Restart. Before `quitAndInstall` the renderer storage is flushed (`session.defaultSession.flushStorageData()`). A Windows `session-end` (log-off, shutdown) turns install-on-quit off.
- Auto off: `available{manual: true}`; the tap downloads, and the update installs on Restart or quit.
- Portable (`PORTABLE_EXECUTABLE_FILE` set): it never downloads or installs. A new version is `newer{portable: true}` with the release page.
- Errors are sorted by `updateErrorKind`: `network`, `not_published` (the release has no `latest.yml` yet), `rate_limited`, `failed`. The log is `logs/updater.log`, renamed to `updater.old.log` past 512 KB.
- IPC: `updater-check` (`{ manual }`), `updater-install`, `updater-state`, `updater-set-auto` (a boolean only), statuses on `updater-status`.

### Android

JS reads the feed. `releaseInfo()` takes GitHub's `releases/latest` answer and picks the one asset `VEYVO-Android-<version>.apk` with its `size` and `digest`. The native plugin `VeyvoUpdater` (`mobile/android/app/src/github/java/com/veyvo/coach/update/`) downloads, checks and installs. A `github` shell without the plugin falls back to browser mode: the APK opens in the browser and Android asks as for any download.

Trust rules (`UpdatePolicy`, `Updater.verify`). The phone installs an update only when all of them hold:
- **URL:** exactly `https://github.com/PepiBikerBTW/VEYVO/releases/download/v<version>/<name>.apk`, with no query, fragment, user info, port or `%`. Redirects are followed by hand: at most 5 hops, https on the default port, and only to `release-assets.githubusercontent.com`, `objects.githubusercontent.com` or the same release prefix.
- **Size:** at most 64 MiB and equal to the asset size; the phone needs 3 × that size free.
- **Digest:** the SHA-256 of the file equals GitHub's `sha256:` digest when the release has one (assets uploaded before June 2025 have none).
- **Archive:** package `com.veyvo.coach`; `versionName` equal to the tag; a `versionCode` above the installed one with the same base (`code / 100 == baseCode / 100`); **signed with the same certificate as the installed app**. The hash and the archive are checked again right before each install.

A file that fails is deleted. `update_invalid`, `update_signature` and `update_not_newer` are remembered for that version, so automatic checks do not fetch it again; a manual check does. `update_download`, `update_storage` and `update_failed` are retried at the next check. The codes and their texts are in `VeyvoPlatform.MESSAGES` (`platform.error.*`).

Install moments:
- **On a tap** (the toast or Settings): on Android 8+ the first install needs the one-time "Install unknown apps" grant for VEYVO. VEYVO explains it, then opens that settings screen (`allowInstalls`). JS waits until 10 s after the last save, so the journal is on disk, then the plugin commits a `PackageInstaller` session and VEYVO closes.
- **In the background:** when VEYVO leaves the screen with a ready update, auto on and install mode `silent`, it schedules job 7301 for at least 60 s later. A download that finishes after VEYVO left the screen schedules it too. The job checks everything again: VEYVO is not visible, no dialog holds unsaved input (`setBusy`), at most one try per 10 min. A job that skips only because of unsaved input or the 10-minute limit schedules itself again.
- **Silent or with a dialog:** an update installs without a system dialog on Android 12+ when the grant is given, and on Android 14+ only when no other store owns updates of the app. Otherwise Android shows its confirm dialog. If Android asks for a tap while VEYVO is in the background, VEYVO cancels that session itself and waits for a tap (`confirm`). A cancelled system dialog keeps the file (`declined`). A dialog closed without an answer (a touch outside it on Android 8 to 13) sends no status and leaves the session pending: when VEYVO is back on screen it shows Install again (`getState` says `awaitingConfirm`), a tap opens the same dialog again, and a newer version replaces that session.

Files: `getNoBackupFilesDir()/veyvo-updater/` holds `state.json` (written through a temp file and rename), `VEYVO-<version>.apk.part` while downloading, and `VEYVO-<version>.apk`. Auto Backup never sees this folder and `file_paths.xml` does not expose it. The plugin clears it once the new version runs.

Manifests: only `src/github/AndroidManifest.xml` adds `REQUEST_INSTALL_PACKAGES`, `UPDATE_PACKAGES_WITHOUT_USER_ACTION`, the status receiver and the job service (both `exported="false"`). `src/main` and the `play` flavor stay INTERNET only. `tests/mobile-sync.test.js` checks the manifests, the plugin's method names against `platform.js`, the error codes and the safety rules in the Java code.

Debug builds: `BuildConfig.UPDATE_TEST_ORIGIN` is `http://127.0.0.1:8787/` (null in release), and `src/githubDebug` allows cleartext for `127.0.0.1` only. `mobile/scripts/update-test-server.mjs` serves a test feed through `adb reverse tcp:8787 tcp:8787`, with fault flags (`--corrupt`, `--size-lie`, `--redirect-to`, `--status`). `mobile/scripts/webview-eval.mjs "<js>"` runs JS in the debug WebView.

**The release key.** Installed phones accept only an APK signed like the installed app. `mobile/android/veyvo-update-cert.sha256` pins the release certificate's SHA-256, and `check-android-build.sh github-apk --pin` refuses any other signer before an upload. Never regenerate the key. Key rotation is not supported: it would need a release that changes the pin file first, and the phone's same-signer rule would refuse the new key, so it needs its own design.

## Design direction

Base: concept **A "Track"**: graphite + one orange signal, Barlow Condensed numerals + Inter UI, goal-gap hero, lane-strip week, charts from real data. Grafted ideas: D's "today" headline + inline 3-tap recovery check-in, C's chart tooltips + range tabs + next-run date in the nav, B's derived notes in the run log. Polished motion allowed (transform/opacity, respects `prefers-reduced-motion`). Responsive: sidebar on desktop, bottom tab bar under 760 px for Android.
