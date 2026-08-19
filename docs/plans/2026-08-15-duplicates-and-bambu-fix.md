# Duplicates Filter + Bambu Studio Launch Fix Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Add a sidebar “Duplicates” filter (exact SHA-256 + same-name possibles) with background hash caching, and fix Bambu Studio launch via bundle ID / URL schemes when the app is installed but path lookup fails.

**Architecture:** Frontend computes duplicate groups from a hash cache (IndexedDB) plus filename index; desktop hashes via a new Tauri command (`hash_stl_file`), browser via Web Crypto. Bambu launch tries bundle ID, alternate app names (`BambuStudio.app`), then platform URL schemes (`bambustudioopen://` / `bambustudio://open?file=`).

**Tech Stack:** Tauri 2, Rust (`sha2`), IndexedDB, vanilla JS UI in `index.html` / `src/main.js`

---

### Task 1: Fix Bambu Studio launch (macOS / Windows / Linux)

**TDD scenario:** Trivial change — manual verify on Mac after rebuild

**Files:**
- Modify: `src-tauri/src/lib.rs` (`launch_bambu_studio`, ~lines 124–210)

**Step 1: Harden macOS launch order**

Try in order until one succeeds:
1. `open -b com.bambulab.bambu-studio -- <absolute-path>`
2. `open -a BambuStudio -- <path>`
3. `open -a "Bambu Studio" -- <path>`
4. Direct binaries:
   - `/Applications/BambuStudio.app/Contents/MacOS/BambuStudio`
   - `/Applications/Bambu Studio.app/Contents/MacOS/Bambu Studio`
5. URL scheme: `open "bambustudioopen://file://<absolute-urlencoded-path>"`

**Step 2: Harden Windows / Linux**

- Windows: keep exe candidates; also try `cmd /C start "" "bambustudio://open?file=<file-url>"`
- Linux: keep PATH/flatpak; also try `xdg-open "bambustudio://open?file=<file-url>"`

**Step 3: Improve error message**

If all fail: `"Bambu Studio not found. Tried bundle ID, app names, and bambustudio URL scheme. Install from bambulab.com or open the .stl manually once."`

**Step 4: Manual check**

Rebuild with `npm run tauri dev` on Mac; use “Open in Bambu Studio” / Start next print.

---

### Task 2: Add Rust `hash_stl_file` command

**TDD scenario:** Trivial — no existing Rust unit tests in repo; verify via invoke from UI

**Files:**
- Modify: `src-tauri/Cargo.toml` — add `sha2 = "0.10"` and `hex = "0.4"` (or encode with existing deps)
- Modify: `src-tauri/src/lib.rs` — add command + register in `invoke_handler`

**Step 1: Add dependency**

```toml
sha2 = "0.10"
```

**Step 2: Implement command**

```rust
#[tauri::command]
fn hash_stl_file(root: String, relative_path: String) -> Result<String, String> {
    let file_path = canonical_stl_path(&root, &relative_path)?;
    use sha2::{Digest, Sha256};
    let bytes = fs::read(&file_path).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&bytes);
    Ok(format!("{digest:x}"))
}
```

Only hash files whose size collides with another (caller decides); command itself just hashes one path.

**Step 3: Register** `hash_stl_file` in `tauri::generate_handler![...]`.

---

### Task 3: IndexedDB hash cache store

**TDD scenario:** Modifying tested code — none; bump DB version carefully

**Files:**
- Modify: `src/main.js` (`DB_VERSION`, `openDB`, helpers)

**Step 1: Bump `DB_VERSION`** and create `hashes` object store in `onupgradeneeded`.

**Step 2: Cache entry shape**

```js
// key = file.id (library-relative path)
{ hash: string, size: number, modifiedMs: number }
```

Invalidate when `size` or `modifiedMs` differs from current file.

**Step 3: Helpers**

- `getCachedHash(file)` / `setCachedHash(file, hash)`
- `loadAllHashCache()` → Map id → entry

---

### Task 4: Background hash queue

**Files:**
- Modify: `src/main.js`

**Step 1: After `scanAndRender`**, call `scheduleDuplicateHashing(files)`.

**Step 2: Size-gate**

Build `Map<size, files[]>`. Only enqueue files where `size` count ≥ 2 and cache miss/stale.

**Step 3: Concurrency**

Process 2–3 at a time:
- Tauri: `invoke('hash_stl_file', { root: rootPath, relativePath: file.path })`
- Browser: read file bytes via handle, `crypto.subtle.digest('SHA-256', buf)`, hex encode

**Step 4: On each hash stored**, if `activeCategory === 'duplicates'`, call `renderGrid()` (and update count).

No progress banner.

---

### Task 5: Duplicate grouping + filter logic

**Files:**
- Modify: `src/main.js` (`getFilteredFiles`, `updateCounts`, new helpers)
- Modify: `index.html` (sidebar button + empty banner styles if needed)

**Step 1: Sidebar**

Under Categories list, add:

```html
<li>
  <button class="view-filter" data-category="duplicates">
    Duplicates <span class="count" id="countDupes">0</span>
  </button>
</li>
```

**Step 2: `buildDuplicateIndex()`**

Returns `{ exactGroups: Map<hash, file[]>, possibleGroups: Map<nameLower, file[]>, memberIds: Set<string> }`

- Exact: hash present and group length ≥ 2
- Possible: same `nameLower`, different folders (`getDirname`), and the pair is **not** already in the same exact group
- `memberIds` = union of all files in either group type

**Step 3: `getFilteredFiles`**

When `activeCategory === 'duplicates'`, keep only `memberIds`. Ignore category/tag category checks for this special view (search + path prefix still apply if desired — prefer search yes, path prefix no / force flat).

**Step 4: Counts**

`countDupes.textContent = memberIds.size`

**Step 5: `setViewFilter` / banners**

Handle `duplicates` like inbox (optional short banner: “Exact matches and same-name copies”). No hashing progress banner.

---

### Task 6: Grouped rendering in Duplicates view

**Files:**
- Modify: `src/main.js` (`renderGrid` / layout path)

**Step 1:** When `activeCategory === 'duplicates'`, don’t use folder cards. Render:

For each group (exact first, largest first; then possible):
- Header row: `Exact match · N copies` or `Same name · N locations`
- Then model cards for files in group (sorted by current `sortMode`)

**Step 2:** Card badge: `Exact` / `Possible` (CSS class on card).

**Step 3:** Empty state when no memberIds: “No duplicates found”.

**Step 4:** Multi-select / context menu / DnD unchanged (cards still have file ids).

---

### Task 7: Wire view filter + docs

**Files:**
- Modify: `src/main.js` (click handlers already use `.view-filter[data-category]`)
- Modify: `README.md` — mention Duplicates + Bambu URL/bundle fix

**Step 1:** Ensure `getLayoutKey` includes `duplicates` category (already includes `activeCategory`).

**Step 2:** README bullets.

**Step 3:** Manual verification checklist:
- [ ] Two identical STL copies → Exact group
- [ ] Same filename different folders, different content → Possible group
- [ ] Unique files absent from view
- [ ] Open in Bambu works with `BambuStudio.app` / bundle ID / URL fallback

---

## Execution notes

- No git repo in `/workspace` — skip commits unless user initializes git.
- Prefer implementing Tasks 1–2 first (Bambu + hash command), then frontend Tasks 3–7.
- Related prior work: sort + watch parent paths already landed; import notification click already landed.
