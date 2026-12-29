#!/usr/bin/env node
/**
 * Remove src-tauri/target — fixes stale/corrupt Rust build artifacts
 * (common when target/ is synced via Dropbox between machines).
 */
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'src-tauri', 'target');

if (process.platform === 'darwin') {
  for (const ignored of ['node_modules', 'src-tauri/target']) {
    const path = join(root, ignored);
    if (existsSync(path)) {
      try {
        execSync(`xattr -w com.dropbox.ignored 1 "${path}"`, { stdio: 'ignore' });
      } catch {
        // ignore if xattr unavailable
      }
    }
  }
}

if (existsSync(target)) {
  rmSync(target, { recursive: true, force: true });
  console.log('Removed src-tauri/target');
} else {
  console.log('src-tauri/target does not exist (nothing to clean)');
}

console.log(
  'Tip: do not run builds while Dropbox is still syncing target/. Mark it ignored so it stays local:\n' +
    '  xattr -w com.dropbox.ignored 1 src-tauri/target',
);
