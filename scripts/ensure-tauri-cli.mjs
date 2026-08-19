#!/usr/bin/env node
/**
 * Fail fast when @tauri-apps/cli's platform binding is missing
 * (common when node_modules was installed on another OS and synced via Dropbox).
 */
import { createRequire } from 'node:module';
import { platform, arch } from 'node:os';

const require = createRequire(import.meta.url);

const expected = {
  'darwin-arm64': '@tauri-apps/cli-darwin-arm64',
  'darwin-x64': '@tauri-apps/cli-darwin-x64',
  'linux-arm64': '@tauri-apps/cli-linux-arm64-gnu',
  'linux-x64': '@tauri-apps/cli-linux-x64-gnu',
  'win32-x64': '@tauri-apps/cli-win32-x64-msvc',
  'win32-arm64': '@tauri-apps/cli-win32-arm64-msvc',
}[`${platform()}-${arch()}`];

try {
  require('@tauri-apps/cli');
  process.exit(0);
} catch (err) {
  const pkg = expected || 'the platform-specific @tauri-apps/cli-* package';
  console.error(`
Tauri CLI native binding is missing (${pkg}).

This usually means node_modules was installed on a different OS and synced
(e.g. Linux → macOS via Dropbox). Do not sync node_modules between machines.

On this Mac, run:

  rm -rf node_modules
  npm install
  npm run tauri dev

Then exclude node_modules from Dropbox sync so it is not overwritten again:
  Dropbox → Preferences → Sync → Selective Sync (or mark the folder ignored).

Details: ${err.cause?.message || err.message}
`);
  process.exit(1);
}
