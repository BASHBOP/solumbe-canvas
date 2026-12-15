#!/usr/bin/env bash
# Publish an already notarized release build to the private macOS update feed.
set -euo pipefail
cd "$(dirname "$0")/.."

repo=BASHBOP/solumbe-canvas
app=${1:?Usage: bash scripts/publish-macos-update.sh /path/to/Solumbe.app [commit]}
target=${2:-$(git rev-parse HEAD)}
version=$(node -p 'require("./package.json").version')
tag=desktop-update-v$version
arch=$(uname -m)
if [[ "$arch" == arm64 ]]; then arch=aarch64; fi
asset="solumbe-macos-$arch.app.tar.gz"
key_dir="$HOME/Library/Application Support/Solumbe Release Signing"
export TAURI_SIGNING_PRIVATE_KEY_PATH=${TAURI_SIGNING_PRIVATE_KEY_PATH:-"$key_dir/updater.key"}
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+x}" ]]; then
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD=$(security find-generic-password -a "$USER" -s 'Solumbe Canvas updater signing' -w)
fi

[[ $(gh repo view "$repo" --json visibility --jq .visibility) == PRIVATE ]]
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist") == "$version" ]]
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist") == com.bashbop.solumbe-canvas ]]
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
spctl --assess --type execute "$app"
node scripts/smoke.mjs "$app/Contents/MacOS/node" "$app/Contents/Resources/app"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
COPYFILE_DISABLE=1 tar -czf "$work/$asset" -C "$(dirname "$app")" "$(basename "$app")"
./node_modules/.bin/tauri signer sign --app-version "$version" "$work/$asset"

if gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft >"$work/release"; then
  [[ $(cat "$work/release") == true ]] || { echo "$tag is already published" >&2; exit 1; }
else
  gh release create "$tag" --repo "$repo" --target "$target" --draft --title "Solumbe $version" --notes "Signed macOS update."
fi
gh release upload "$tag" "$work/$asset" --repo "$repo" --clobber
asset_id=$(gh release view "$tag" --repo "$repo" --json assets --jq ".assets[] | select(.name == \"$asset\") | .apiUrl")
[[ "$asset_id" == https://api.github.com/repos/BASHBOP/solumbe-canvas/releases/assets/* ]]
jq -n --arg version "$version" --arg url "$asset_id" --arg platform "darwin-$arch" --rawfile signature "$work/$asset.sig" \
  '{version: $version, platforms: {($platform): {url: $url, signature: ($signature | rtrimstr("\n"))}}}' >"$work/solumbe-update.json"
gh release upload "$tag" "$work/solumbe-update.json" --repo "$repo" --clobber
gh release edit "$tag" --repo "$repo" --draft=false --latest=false
