#!/usr/bin/env bash
# Sign a built Solumbe .app with Developer ID so that Apple's notary accepts it.
#
# Tauri signs the app's own executables, but not native Node modules bundled as
# resources (skia.darwin-*.node from @napi-rs/canvas). The notary rejects a
# bundle with any Mach-O file that lacks a Developer ID signature, a secure
# timestamp or the hardened runtime. This signs, inside out:
#
#   1. every Mach-O file under Contents/Resources,
#   2. every executable in Contents/MacOS but the main one (the Node sidecar),
#      with the app's entitlements, since Node needs JIT,
#   3. the app itself, which seals the resources signed in step 1.
#
# It then verifies the signatures and loads @napi-rs/canvas under each
# architecture the bundled Node carries. Run it between `tauri build` and
# `xcrun notarytool submit`; docs/reference.md has the whole release flow.
#
#   APPLE_SIGNING_IDENTITY="Developer ID Application: …" bash scripts/sign-macos-resources.sh path/to/Solumbe.app
set -euo pipefail

app=${1:?Usage: APPLE_SIGNING_IDENTITY=… bash scripts/sign-macos-resources.sh /path/to/Solumbe.app}
app=$(cd "$app" && pwd)
cd "$(dirname "$0")/.."
identity=${APPLE_SIGNING_IDENTITY:?Set APPLE_SIGNING_IDENTITY to the Developer ID Application identity in the keychain}
entitlements=src-tauri/entitlements.plist

[[ -d "$app/Contents/Resources" ]] || { echo "$app is not an app bundle" >&2; exit 1; }
[[ "$identity" == "Developer ID Application:"* ]] || { echo "APPLE_SIGNING_IDENTITY must be a Developer ID Application identity; the notary refuses others" >&2; exit 1; }

is_macho() { file -b "$1" | grep -q '^Mach-O'; }
sign() { codesign --force --timestamp --options runtime --sign "$identity" "$@"; }

count=0
while IFS= read -r -d '' file; do
  if is_macho "$file"; then
    sign "$file"
    echo "signed ${file#"$app/"}"
    count=$((count + 1))
  fi
done < <(find "$app/Contents/Resources" -type f -print0)
echo "signed $count Mach-O file(s) under Contents/Resources"

main=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
for file in "$app/Contents/MacOS/"*; do
  [[ "$(basename "$file")" == "$main" ]] && continue
  is_macho "$file" || continue
  sign --entitlements "$entitlements" "$file"
  echo "signed ${file#"$app/"}"
done

sign --entitlements "$entitlements" "$app"
echo "signed $(basename "$app")"

codesign --verify --deep --strict --verbose=2 "$app"

# Every Mach-O in the bundle must carry the identity, a secure timestamp and the hardened runtime.
team=$(sed -E 's/.*\(([A-Z0-9]+)\)$/\1/' <<<"$identity")
while IFS= read -r -d '' file; do
  is_macho "$file" || continue
  details=$(codesign -d --verbose=4 "$file" 2>&1)
  grep -q "^TeamIdentifier=$team\$" <<<"$details" || { echo "${file#"$app/"} is not signed by team $team" >&2; exit 1; }
  grep -q '^Timestamp=' <<<"$details" || { echo "${file#"$app/"} has no secure timestamp" >&2; exit 1; }
  grep -q 'flags=.*runtime' <<<"$details" || { echo "${file#"$app/"} lacks the hardened runtime" >&2; exit 1; }
done < <(find "$app/Contents" -type f -print0)
echo "every Mach-O file is signed by $team with a timestamp and the hardened runtime"

node="$app/Contents/MacOS/node"
canvas="$app/Contents/Resources/app/node_modules/@napi-rs/canvas"
for slice in $(lipo -archs "$node"); do
  loaded=$(arch "-$slice" "$node" -e 'require(process.argv[1]).createCanvas(2, 2).getContext("2d"); console.log(process.arch)' "$canvas")
  echo "@napi-rs/canvas loads under $slice ($loaded) Node"
done
