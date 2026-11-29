#!/usr/bin/env bash
# Generate the platform folders for the ta-bench-mobile fixture and pin its ids.
#
#   ./bootstrap.sh                 android, ios and linux folders; plain build (no TestingAgent bridge)
#   ./bootstrap.sh --with-bridge   also install the reviewed TestingAgent bridge (debug and profile builds only)
#
# Only lib/, test/, tool/, pubspec.yaml and analysis_options.yaml are committed; the platform folders are generated
# here. Android applicationId and iOS bundle id are both `internal.testingagent.pilot` (on the device allowlist).
# Works on macOS and Linux. No network access beyond what `flutter create` / `flutter pub get` need.
set -euo pipefail
cd "$(dirname "$0")"
APP_ID=internal.testingagent.pilot
SCHEME=tapilot
BRIDGE_SRC=../../targets/nepolive/flutter/testingagent_bridge.dart
BRIDGE_SHA256=4116aa75066a660b951a70a5f90629a9d41a5c825fe67fbd520e31cb164e3320
WITH_BRIDGE=0
for a in "$@"; do
  case "$a" in
    --with-bridge) WITH_BRIDGE=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

command -v flutter >/dev/null || { echo "flutter is not on PATH" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

had_widget_test=0
[ -f test/widget_test.dart ] && had_widget_test=1
flutter create --platforms=android,ios,linux --org internal.testingagent --project-name pilot .
# `flutter create` adds a counter-app smoke test when none exists; it does not apply to this app.
if [ "$had_widget_test" = 0 ] && [ -f test/widget_test.dart ] && grep -q MyApp test/widget_test.dart; then rm test/widget_test.dart; fi

# ---- Android: id, cleartext to the bench backend, deep links ----------------------------------------------------------
for g in android/app/build.gradle android/app/build.gradle.kts; do
  [ -f "$g" ] || continue
  perl -0pi -e 's/applicationId\s*=?\s*"[^"]*"/applicationId = "'"$APP_ID"'"/' "$g"
  perl -0pi -e 's/namespace\s*=?\s*"[^"]*"/namespace = "'"$APP_ID"'"/' "$g"
  grep -q "applicationId = \"$APP_ID\"" "$g" || { echo "could not set applicationId in $g" >&2; exit 1; }
done
M=android/app/src/main/AndroidManifest.xml
grep -q 'android.permission.INTERNET' "$M" || perl -0pi -e 's#<application#<uses-permission android:name="android.permission.INTERNET"/>\n    <application#' "$M"
grep -q 'usesCleartextTraffic' "$M" || perl -0pi -e 's#<application#<application android:usesCleartextTraffic="true"#' "$M"
if ! grep -q "android:scheme=\"$SCHEME\"" "$M"; then
  perl -0pi -e 's#(<activity[^>]*android:name="\.MainActivity"[^>]*>)#$1\n            <meta-data android:name="flutter_deeplinking_enabled" android:value="true"/>\n            <intent-filter>\n                <action android:name="android.intent.action.VIEW"/>\n                <category android:name="android.intent.category.DEFAULT"/>\n                <category android:name="android.intent.category.BROWSABLE"/>\n                <data android:scheme="'"$SCHEME"'" android:host="open"/>\n            </intent-filter>#s' "$M"
fi

# ---- iOS: bundle id, local HTTP, deep links ----------------------------------------------------------------------------
P=ios/Runner.xcodeproj/project.pbxproj
if [ -f "$P" ]; then
  perl -pi -e 's/PRODUCT_BUNDLE_IDENTIFIER = internal\.testingagent\.pilot\.RunnerTests;/PRODUCT_BUNDLE_IDENTIFIER = '"$APP_ID"'.RunnerTests;/; s/PRODUCT_BUNDLE_IDENTIFIER = (?!internal\.testingagent\.pilot)[^;]*;/PRODUCT_BUNDLE_IDENTIFIER = '"$APP_ID"';/' "$P"
fi
PL=ios/Runner/Info.plist
if [ -f "$PL" ] && [ -x /usr/libexec/PlistBuddy ]; then
  B=/usr/libexec/PlistBuddy
  $B -c 'Print :NSAppTransportSecurity' "$PL" >/dev/null 2>&1 || {
    $B -c 'Add :NSAppTransportSecurity dict' "$PL"
    $B -c 'Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true' "$PL"
    $B -c 'Add :NSAppTransportSecurity:NSAllowsArbitraryLoads bool true' "$PL"
  }
  $B -c 'Print :FlutterDeepLinkingEnabled' "$PL" >/dev/null 2>&1 || $B -c 'Add :FlutterDeepLinkingEnabled bool true' "$PL"
  $B -c 'Print :CFBundleURLTypes' "$PL" >/dev/null 2>&1 || {
    $B -c 'Add :CFBundleURLTypes array' "$PL"
    $B -c 'Add :CFBundleURLTypes:0 dict' "$PL"
    $B -c "Add :CFBundleURLTypes:0:CFBundleURLName string $APP_ID" "$PL"
    $B -c 'Add :CFBundleURLTypes:0:CFBundleURLSchemes array' "$PL"
    $B -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string $SCHEME" "$PL"
  }
elif [ -f "$PL" ]; then
  echo "note: PlistBuddy not found (not macOS); iOS Info.plist left unchanged" >&2
fi

# ---- TestingAgent bridge (optional) ------------------------------------------------------------------------------------
if [ "$WITH_BRIDGE" = 1 ]; then
  [ "$(sha256 "$BRIDGE_SRC")" = "$BRIDGE_SHA256" ] || { echo "bridge sha256 does not match the reviewed pin" >&2; exit 1; }
  cp "$BRIDGE_SRC" lib/testingagent_bridge.dart
  cp tool/ta_hook_bridge.dart.txt lib/ta_hook.dart
  echo "TestingAgent bridge installed (lib/testingagent_bridge.dart, lib/ta_hook.dart). Revert with: git checkout lib/ta_hook.dart && rm lib/testingagent_bridge.dart"
fi

flutter pub get
echo "ready: android id $APP_ID, ios bundle $APP_ID, deep links $SCHEME://open/<path>"
