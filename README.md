# VEYVO

VEYVO is a running journal for Windows and Android, in Czech and English. Log each run's distance, time and perceived effort (1–10). VEYVO builds a training plan for your goal (5 km to a marathon, or general fitness), tracks how far you are from it, shows charts, records and milestones from your own runs, and exports structured workouts to your watch.

## Features

- **Přehled (overview):** today's headline, the goal gap, the next session, an inline recovery check-in, this week and recent runs.
- **Můj plán (plan):** a plan generated on the device from the goal, race date, running days and current running (run-walk start for beginners, phases, recovery weeks, taper, race day), adapted to what was really run. Paces come from a race or test and apply once confirmed. Also the next workout as steps, moving, skipping or easing a session, a plan overview, and a session library (easy, 6×400 m, 5×1 km, 3×2 km threshold, long run, 5 km test). Rules: [docs/plan-engine.md](docs/plan-engine.md).
- **Health questions and readiness:** seven questions before any all-out session, and a check-in (illness, pain, recovery, morning heart rate) before key sessions. General training guidance, not medical advice.
- **Time estimates:** a likely and a wider range from a race or test and weekly volume, frozen before a race and compared with the result. A range, not a promise.
- **Výkonnost (progress):** pace and weekly-volume charts, a run log with derived notes, personal records and milestones.
- **Před během (pre-run):** source-based nutrition and preparation timeline, carb calculator, checklist and notes.
- **Do hodinek (send to watch):** Garmin `.fit` (USB), Apple Watch `.workout` (via iPhone), COROS / Suunto / Huawei / Amazfit / wireless Garmin via intervals.icu, Zwift / TrainingPeaks `.zwo`, and text for everything else.
- **Data:** stored locally on the device, automatic daily backups on the device, export/import of backup files, optional Strava import (Windows).
- **Account (optional):** an end-to-end encrypted cloud backup for when the app is deleted or the phone changes. Email, password and a recovery code; the server stores only ciphertext. It runs at the author's home and usually sleeps at night. Everything works without it. Protocol and operations: [docs/accounts.md](docs/accounts.md).
- **Updates:** the Windows app and the Android APK from GitHub look for a new version every 4 hours. They download and install it on their own, or only report it when automatic updates are off (Settings › Aktualizace). The portable Windows app only reports a new version. The Google Play and App Store versions update through the store.

## Development

- `npm test` runs the unit tests (Node 22+).
- `npm run test:ui` runs the Electron UI tests.
- `npm start` starts the Windows app; `npm run build` creates the Windows installer and portable app.
- Android: `cd mobile && npm ci && npm run build:debug` builds a debug APK of the `github` flavor at `mobile/android/app/build/outputs/apk/github/debug/app-github-debug.apk` (Java 21 and the Android SDK required). Release signing reads `VEYVO_KEYSTORE_PATH`, `VEYVO_KEYSTORE_PASSWORD`, `VEYVO_KEY_ALIAS` and `VEYVO_KEY_PASSWORD` from the environment.
  - The Android project has two product flavors. `github` is the APK on GitHub releases, with the app's own updater. `play` is the Google Play bundle, with no updater, no GitHub calls and no Strava. The web assets must be synced for the same channel (`npm run sync` or `npm run sync:play`); the Gradle build stops otherwise.
  - `npm run build:github:apk` (same as `build:release`) builds the GitHub APK at `mobile/android/app/build/outputs/apk/github/release/app-github-release.apk`.
  - `npm run build:play:aab` builds the Google Play bundle at `mobile/android/app/build/outputs/bundle/playRelease/app-play-release.aab`. `npm run build:play:debug` builds a debug Play APK. A repeat Play upload of the same version needs `VEYVO_BUILD_NUMBER=1`, `2`, … (versionCode = major·1000000 + minor·10000 + patch·100 + build). See [build channels](docs/architecture.md#build-channels).
  - Android Studio: pick the `githubDebug` build variant. On a device or emulator: `npx cap run android --flavor github`. A plain `assembleDebug` builds both flavors and fails on purpose at the channel check.
  - `npm run test:android` runs the JVM tests of the updater's rules (`testGithubDebugUnitTest`).
  - `bash mobile/scripts/check-android-build.sh <github-apk|play-apk|play-aab> <file> [--release] [--pin <file>]` checks a built artifact: permissions, the synced channel, the updater classes and, with `--pin`, the release certificate. CI and [docs/releasing.md](docs/releasing.md) run it before any upload.
- Releases: [docs/releasing.md](docs/releasing.md).

Architecture: [docs/architecture.md](docs/architecture.md) and [docs/ui-architecture.md](docs/ui-architecture.md).

Fonts: Inter and Barlow Condensed (SIL Open Font License). Apple workout encoding: vendored [@bibixx/workoutkit](https://github.com/bibixx/workoutkit) (MIT).
