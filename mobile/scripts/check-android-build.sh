#!/usr/bin/env bash
# Checks a built Android artifact before it is uploaded anywhere (CI and docs/releasing.md):
#
#   bash mobile/scripts/check-android-build.sh <github-apk|play-apk|play-aab> <file> [--release] [--pin <file>]
#
#   github-apk  the GitHub APK: INTERNET plus both installer permissions, package com.veyvo.coach, web assets
#               of the 'github' channel, and the updater plugin class in the dex.
#               --release  also: no trace of the debug test feed (127.0.0.1:8787) anywhere in the APK.
#               --pin <f>  also: exactly one signer whose certificate SHA-256 equals the one line in <f>
#                          (mobile/android/veyvo-update-cert.sha256). Installed apps only accept updates from
#                          that key, so a wrong key must never reach a release.
#   play-apk    a debug Play APK: no installer permission, no updater class, 'play' web assets without the
#               GitHub updater.
#   play-aab    the Play bundle: the same rules on base/manifest, base/dex and base/assets.
#
# Tools: aapt2 and apksigner from the newest build-tools of $ANDROID_HOME, $ANDROID_SDK_ROOT or ~/Android/Sdk.
# Counts use `grep -ac`, never `grep -q`: with pipefail, -q exits at the first match, unzip gets SIGPIPE
# and the pipeline fails even though the text is there.
set -euo pipefail

usage() {
  echo "usage: check-android-build.sh <github-apk|play-apk|play-aab> <file> [--release] [--pin <file>]" >&2
  exit 2
}

[ "$#" -ge 2 ] || usage
kind=$1
file=$2
shift 2
release=0
pin=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --release) release=1 ;;
    --pin) [ "$#" -ge 2 ] || usage; pin=$2; shift ;;
    *) usage ;;
  esac
  shift
done
case "$kind" in github-apk|play-apk|play-aab) ;; *) usage ;; esac
if [ "$kind" != github-apk ] && { [ "$release" = 1 ] || [ -n "$pin" ]; }; then
  echo "check-android-build: --release and --pin apply to github-apk only" >&2
  exit 2
fi
[ -f "$file" ] || { echo "check-android-build: $file does not exist" >&2; exit 1; }

failures=0
pass() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1" >&2; failures=$((failures + 1)); }

# count <extended regex> <command...>: matching lines in the command's output (0 when none).
count() {
  local pattern=$1 n
  shift
  n=$("$@" | grep -acE -- "$pattern") || true
  echo "${n:-0}"
}
# counti: the same, case-insensitive.
counti() {
  local pattern=$1 n
  shift
  n=$("$@" | grep -aciE -- "$pattern") || true
  echo "${n:-0}"
}
want_some() { # want_some <label> <count>
  if [ "$2" -gt 0 ]; then pass "$1"; else bad "$1"; fi
}
want_none() { # want_none <label> <count>
  if [ "$2" -eq 0 ]; then pass "$1"; else bad "$1 ($2 hit(s))"; fi
}

# The archive must be readable, and every entry pattern used below must exist (unzip -p of a missing entry
# prints nothing, which would make a "none" check pass by accident).
unzip -tqq "$file" >/dev/null || { echo "check-android-build: $file is not a valid archive" >&2; exit 1; }
has_entry() { # has_entry <unzip pattern>
  local n
  n=$(unzip -Z1 "$file" "$1" 2>/dev/null | grep -ac .) || true
  [ "${n:-0}" -gt 0 ]
}
need_entry() {
  if has_entry "$1"; then return 0; fi
  echo "check-android-build: $file has no entry $1" >&2
  exit 1
}

sdk=""
for dir in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk"; do
  if [ -n "$dir" ] && [ -d "$dir/build-tools" ]; then sdk=$dir; break; fi
done
tool() { # tool <name>: the newest build-tools copy of <name>
  local found=""
  if [ -n "$sdk" ]; then
    found=$(ls -d "$sdk"/build-tools/*/ 2>/dev/null | sort -V | while read -r bt; do
      if [ -x "${bt}$1" ]; then echo "${bt}$1"; fi
    done | tail -n 1)
  fi
  if [ -z "$found" ]; then
    echo "check-android-build: $1 not found in build-tools (set ANDROID_HOME)" >&2
    exit 1
  fi
  echo "$found"
}

FORBIDDEN_JS='VeyvoUpdater|api\.github\.com|releases/latest'
INSTALLER='REQUEST_INSTALL_PACKAGES|UPDATE_PACKAGES_WITHOUT_USER_ACTION'

echo "check-android-build: $kind $file"
case "$kind" in
  github-apk|play-apk)
    aapt2=$(tool aapt2)
    need_entry 'classes*.dex'
    need_entry 'assets/public/src/build-info.js'
    need_entry 'assets/public/src/platform.js'
    perms=$("$aapt2" dump permissions "$file")
    badging=$("$aapt2" dump badging "$file")
    want_some "package com.veyvo.coach" "$(count "^package: name='com\.veyvo\.coach'" echo "$badging")"
    want_some "INTERNET permission" "$(count "name='android\.permission\.INTERNET'" echo "$perms")"
    want_some "MainActivity in the dex (positive control)" "$(count 'Lcom/veyvo/coach/MainActivity;' unzip -p "$file" 'classes*.dex')"
    if [ "$kind" = github-apk ]; then
      want_some "REQUEST_INSTALL_PACKAGES permission" "$(count "name='android\.permission\.REQUEST_INSTALL_PACKAGES'" echo "$perms")"
      want_some "UPDATE_PACKAGES_WITHOUT_USER_ACTION permission" "$(count "name='android\.permission\.UPDATE_PACKAGES_WITHOUT_USER_ACTION'" echo "$perms")"
      want_some "build-info.js has channel 'github'" "$(count "channel: 'github'" unzip -p "$file" assets/public/src/build-info.js)"
      want_some "updater plugin in the dex" "$(count 'Lcom/veyvo/coach/update/VeyvoUpdaterPlugin;' unzip -p "$file" 'classes*.dex')"
      if [ "$release" = 1 ]; then
        want_none "no debug test feed (127.0.0.1:8787)" "$(count '127\.0\.0\.1:8787' unzip -p "$file")"
        want_none "not debuggable" "$(count 'application-debuggable' echo "$badging")"
      fi
      if [ -n "$pin" ]; then
        [ -f "$pin" ] || { echo "check-android-build: pin file $pin does not exist" >&2; exit 1; }
        expected=$(tr -d ' \r\n' < "$pin")
        if ! [[ "$expected" =~ ^[0-9a-f]{64}$ ]]; then
          echo "check-android-build: $pin must hold one lower-case SHA-256 hex line" >&2
          exit 1
        fi
        apksigner=$(tool apksigner)
        certs=$("$apksigner" verify -v --print-certs "$file" 2>/dev/null) || { bad "apksigner verify"; certs=""; }
        want_some "exactly one signer" "$(count '^Number of signers: 1$' echo "$certs")"
        want_some "signer certificate SHA-256 equals $pin" "$(count "^Signer #1 certificate SHA-256 digest: ${expected}$" echo "$certs")"
        want_none "no second signer" "$(count '^Signer #2 ' echo "$certs")"
      fi
    else
      want_none "no installer permission" "$(count "$INSTALLER" echo "$perms")"
      want_none "no updater classes (com/veyvo/coach/update/) in the dex" "$(count 'com/veyvo/coach/update/' unzip -p "$file" 'classes*.dex')"
      want_some "build-info.js has channel 'play'" "$(count "channel: 'play'" unzip -p "$file" assets/public/src/build-info.js)"
      want_some "web assets present (VeyvoPlatform in the JS)" "$(count 'VeyvoPlatform' unzip -p "$file" 'assets/public/src/*.js')"
      want_none "no GitHub updater in the web assets" "$(count "$FORBIDDEN_JS" unzip -p "$file" 'assets/public/src/*.js')"
      want_none "no .apk in the web assets" "$(counti '\.apk\b' unzip -p "$file" 'assets/public/src/*.js')"
    fi
    ;;
  play-aab)
    need_entry 'base/manifest/AndroidManifest.xml'
    need_entry 'base/dex/*.dex'
    need_entry 'base/assets/public/src/build-info.js'
    need_entry 'base/assets/public/src/platform.js'
    want_some "INTERNET permission in base/manifest" "$(count 'android\.permission\.INTERNET' unzip -p "$file" base/manifest/AndroidManifest.xml)"
    want_none "no installer permission, receiver or job service in base/manifest" \
      "$(count "$INSTALLER|InstallStatusReceiver|InstallJobService" unzip -p "$file" base/manifest/AndroidManifest.xml)"
    want_some "MainActivity in base/dex (positive control)" "$(count 'Lcom/veyvo/coach/MainActivity;' unzip -p "$file" 'base/dex/*.dex')"
    want_none "no updater classes (com/veyvo/coach/update/) in base/dex" "$(count 'com/veyvo/coach/update/' unzip -p "$file" 'base/dex/*.dex')"
    want_some "build-info.js has channel 'play'" "$(count "channel: 'play'" unzip -p "$file" base/assets/public/src/build-info.js)"
    want_some "web assets present (VeyvoPlatform in the JS)" "$(count 'VeyvoPlatform' unzip -p "$file" 'base/assets/public/src/*.js')"
    want_none "no GitHub updater in the web assets" "$(count "$FORBIDDEN_JS" unzip -p "$file" 'base/assets/public/src/*.js')"
    want_none "no .apk in the web assets" "$(counti '\.apk\b' unzip -p "$file" 'base/assets/public/src/*.js')"
    ;;
esac

if [ "$failures" -gt 0 ]; then
  echo "check-android-build: $failures check(s) failed for $file" >&2
  exit 1
fi
echo "check-android-build: $kind OK"
