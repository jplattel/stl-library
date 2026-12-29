#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="STL Library.app"
BUNDLE_DIR="$ROOT/src-tauri/target/release/bundle/macos"
SOURCE_APP="$BUNDLE_DIR/$APP_NAME"
DEST_APP="/Applications/$APP_NAME"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script must run on macOS (found: $(uname -s))." >&2
  exit 1
fi

cd "$ROOT"

# target/ and node_modules must stay local — never sync via Dropbox between machines.
for ignored in node_modules src-tauri/target; do
  if [[ -e "$ignored" ]]; then
    xattr -w com.dropbox.ignored 1 "$ignored" 2>/dev/null || true
  fi
done

need_install=0
if [[ ! -d node_modules/@tauri-apps/cli-darwin-arm64 ]] && [[ ! -d node_modules/@tauri-apps/cli-darwin-x64 ]]; then
  need_install=1
fi
if [[ -d node_modules/@tauri-apps/cli-linux-arm64-gnu ]] || [[ -d node_modules/@tauri-apps/cli-linux-x64-gnu ]]; then
  echo "Detected Linux node_modules (Dropbox sync). Reinstalling for macOS..."
  rm -rf node_modules
  need_install=1
fi
if [[ "$need_install" -eq 1 ]]; then
  echo "Installing macOS npm dependencies..."
  npm install
fi

echo "Cleaning stale Rust build artifacts (fixes missing app_hide.toml / rustc temp dir errors)..."
npm run tauri:clean

echo "Building STL Library..."
# Only the .app bundle: the DMG step fails inside the Dropbox-synced target dir
# and is not needed to install locally. Build a DMG explicitly if you need one.
npm run tauri build -- --bundles app

if [[ ! -d "$SOURCE_APP" ]]; then
  echo "Expected app bundle not found at: $SOURCE_APP" >&2
  exit 1
fi

if [[ -d "$DEST_APP" ]]; then
  echo "Removing existing $DEST_APP"
  rm -rf "$DEST_APP"
fi

echo "Installing to $DEST_APP"
cp -R "$SOURCE_APP" "$DEST_APP"

echo "Done. Installed $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DEST_APP/Contents/Info.plist" 2>/dev/null || echo 'STL Library') to /Applications."
