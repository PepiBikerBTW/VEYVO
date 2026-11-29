# Releasing VEYVO

One version tag gives one GitHub release with the Windows files and the Android APK. Installed apps only see a **published** release (GitHub's `releases/latest` skips drafts), so a release is published only once both update feeds are in it:

| Asset | Used by |
|---|---|
| `VEYVO-Setup-<version>-x64.exe` and its `.blockmap` | the Windows installer; electron-updater downloads it |
| `VEYVO-Portable-<version>-x64.exe` | the portable Windows app (it never updates itself) |
| `latest.yml` | the Windows update feed |
| `VEYVO-Android-<version>.apk` | the Android update feed (`releaseInfo()` in `src/platform.js`) |

The Google Play bundle and the iPhone app do not go on the GitHub release. The Play bundle is a workflow artifact (job `play-bundle`, see [store/owner-checklist.md](store/owner-checklist.md)); the iPhone app is built on the Mac ([ios-release.md](ios-release.md)).

## 1. Before the tag

1. If the version changes what data leaves the device, change the privacy policy (`site/privacy/`) first ([store/declarations.md](store/declarations.md)).
2. Raise the version in both places and in the iOS project:
   ```
   npm version X.Y.Z --no-git-tag-version
   cd mobile && npm version X.Y.Z --no-git-tag-version && npm run ios:version
   ```
3. Run the tests:
   - `npm test`;
   - `npm run test:ui` (the `windows-ui` CI job runs it; by hand see [ui-architecture.md](ui-architecture.md));
   - `cd mobile && npm run build:debug && npm run test:android`;
   - `bash mobile/scripts/check-android-build.sh github-apk mobile/android/app/build/outputs/apk/github/debug/app-github-debug.apk`;
   - `cd mobile && npm run build:play:aab`, then `bash scripts/check-android-build.sh play-aab android/app/build/outputs/bundle/playRelease/app-play-release.aab`, then `npm run sync` to go back to the `github` web assets.
4. Commit and push `main`.

## 2. Tag: CI makes a draft

```
git tag vX.Y.Z
git push origin vX.Y.Z
```

`.github/workflows/release.yml` then runs:
- `version-guard`: the tag must equal the version in `package.json`.
- `create-release`: a **draft** release "VEYVO X.Y.Z" with generated notes.
- `windows`: tests, the Windows build, then `gh release upload` of the `.exe` files, the `.blockmap` files and `latest.yml`.
- `android`: only when the signing secrets exist. It builds `assembleGithubRelease`, runs `check-android-build.sh github-apk … --release --pin` and uploads `VEYVO-Android-X.Y.Z.apk`.
- `play-bundle`: the signed Play bundle as a workflow artifact, only when the signing secrets exist.
- `publish`: publishes the draft as the latest release when it has both `latest.yml` and the APK. Otherwise it leaves the draft and prints the manual steps below in the job summary.

A re-run on a tag whose release is already published stops in `create-release` with an error, so `windows`, `android` and `publish` are skipped and no published file is replaced. Only `play-bundle` runs again, so a failed Play bundle can still be rebuilt with "Re-run all jobs".

## 3. The Android APK by hand

CI has no Android signing secrets for now, so the `android` job skips and the release stays a draft. Do this on the computer that holds the release key (`~/.veyvo-keys`), from the tagged commit with a clean working tree:

```
set -a; . ~/.veyvo-keys/signing.env; set +a
cd mobile && npm run build:github:apk
mkdir -p ../release
cp android/app/build/outputs/apk/github/release/app-github-release.apk ../release/VEYVO-Android-X.Y.Z.apk
bash scripts/check-android-build.sh github-apk ../release/VEYVO-Android-X.Y.Z.apk --release --pin android/veyvo-update-cert.sha256
gh release upload vX.Y.Z ../release/VEYVO-Android-X.Y.Z.apk --clobber
gh release view vX.Y.Z --json assets --jq '.assets[].name'
gh release edit vX.Y.Z --draft=false --latest
```

- Publish only when the asset list shows `latest.yml` and the APK (wait for the `windows` job).
- Never print, echo or log the variables from `signing.env`, and do not run these steps with `set -x`. Never copy the keystore anywhere and never generate a new key: installed phones accept updates only from this key.
- Stop when the check fails. A failed `--pin` check means the APK is not signed with the release key.
- `release/` is git-ignored; nothing from it is committed.

## Rules

- **Exactly one `.apk` per release**, named `VEYVO-Android-<version>.apk`. The app picks the first `.apk` of the release that is not named "debug" (0.4.x and the updater alike), so a second APK could be the one phones install. Never upload a debug APK or a second APK.
- **Never replace a published APK.** A phone may already be downloading it, and a file with another digest fails the check (`update_invalid`). If a published APK is broken, release a new patch version.
- **Keep the Windows file names stable** (`nsis.artifactName` and `portable.artifactName` in `package.json`) and always upload the `.blockmap` files. electron-updater compares the new blockmap with the installed version's one to download only the changed parts; without them it downloads the whole installer.
- **Never publish without both feeds.** Without the APK, phones show the version as "newer" without a file and check again every 20 min. Without `latest.yml`, Windows reports that the version is still being published.
- The release key's certificate is pinned in `mobile/android/veyvo-update-cert.sha256`. Changing the key is not supported (see [architecture.md › Self-update](architecture.md#self-update-github-channel)).
- Phones on 0.4.x get the first updater version the old way: the APK opens in the browser and Android asks. From then on VEYVO installs updates itself.

## Testing a release

**Windows** (the owner's PC):
- Install the previous version with the NSIS installer. After the new release is published, open VEYVO: Settings › Aktualizace shows the download, then "připravená", and Restartovat starts the new version. `%APPDATA%\VEYVO\logs\updater.log` exists.

The next two checks apply from 0.5.0 (the first version with the new updater) to later versions. A 0.4.x starting point behaves the old way:
- From 0.5.0 on: turn "Automatické aktualizace" off. A new version then shows "Stáhnout verzi …" and nothing downloads until the click.
- From 0.5.0 on: run the previous portable `.exe`. It shows the new version with Otevřít vydání, downloads nothing and installs nothing on quit.
- A 0.4.x portable `.exe` has no such switch. It downloads the new NSIS installer and runs it silently on quit, once, which puts an installed VEYVO next to the portable one. Say so in the 0.5.0 release notes: portable users can then use the installed copy or uninstall it.

**Android phone:**
- With the previous version installed from GitHub, open VEYVO and tap Settings › Aktualizace › Zkontrolovat. The update downloads.
- The first time, Nainstalovat explains the one-time permission and opens "Install unknown apps" for VEYVO. Turn it on and go back.
- On Android 12 and later, leave VEYVO for a minute: the update installs without a dialog. On Android 8 to 11, Android asks to confirm each update.
- Reopen VEYVO: the toast "Aktualizováno na verzi X.Y.Z." shows and the last logged run is still there.
- Optional check over USB: `adb shell dumpsys package com.veyvo.coach | grep -E "versionName|versionCode|installerPackageName"`.

**Emulator, before a release:** the debug build reads a local test feed. Serve a newer debug APK with `node mobile/scripts/update-test-server.mjs --dir <feed> --port 8787`, run `adb reverse tcp:8787 tcp:8787`, and start a download from the debug WebView with `node mobile/scripts/webview-eval.mjs "<js>"`. The server's fault flags (`--corrupt`, `--size-lie`, `--redirect-to`, `--status`) test the refusals.
