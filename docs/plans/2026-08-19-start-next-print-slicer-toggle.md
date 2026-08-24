# Start next print slicer toggle Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Turn **Start next print** into a split button that starts the newest To-print model in a persisted Bambu or Prusa preference, with a chevron menu that starts immediately and remembers the choice, plus color + letter badge.

**Architecture:** Persist `bambu` | `prusa` in `localStorage`. Primary click uses the saved slicer; chevron opens a compact menu whose items set preference then call the same start path. CSS `data-slicer` drives green/`B` vs orange/`P` styling. Reuse existing `openInBambuStudio` / `openInPrusaSlicer`.

**Tech Stack:** Vanilla JS (`src/main.js`), HTML/CSS (`index.html`), existing Tauri slicer commands (unchanged).

**Design doc:** `docs/plans/2026-08-19-start-next-print-slicer-toggle-design.md`

**Note:** Workspace is on `main` with prior uncommitted drag-icon work. Prefer committing related files with each task if git author is available; otherwise skip commits and note it.

---

### Task 1: Preference helpers + button state API

**TDD scenario:** New feature — prefer a tiny pure normalizer with a Node/assert smoke, or judgment if keeping everything inline in `main.js` (no test harness). Prefer extracting pure `normalizeNextPrintSlicer(value)` and verifying with a one-liner `node -e` assert.

**Files:**
- Modify: `src/main.js` (near `SORT_KEY` / `updateStartNextPrintBtn` / `startNextPrint`)

**Step 1: Add constants and pure normalize**

```javascript
const NEXT_PRINT_SLICER_KEY = 'stl-library-next-print-slicer';
const NEXT_PRINT_SLICERS = ['bambu', 'prusa'];

function normalizeNextPrintSlicer(value) {
  return NEXT_PRINT_SLICERS.includes(value) ? value : 'bambu';
}
```

**Step 2: Smoke-check normalize (optional but preferred)**

```bash
cd /workspace && node -e "
function normalizeNextPrintSlicer(value) {
  return ['bambu','prusa'].includes(value) ? value : 'bambu';
}
console.assert(normalizeNextPrintSlicer('prusa') === 'prusa');
console.assert(normalizeNextPrintSlicer('nope') === 'bambu');
console.assert(normalizeNextPrintSlicer(null) === 'bambu');
console.log('ok');
"
```

Expected: `ok`

**Step 3: Wire load/save + update button chrome**

```javascript
let nextPrintSlicer = normalizeNextPrintSlicer(localStorage.getItem(NEXT_PRINT_SLICER_KEY));

function getNextPrintSlicer() {
  return nextPrintSlicer;
}

function setNextPrintSlicer(slicer) {
  nextPrintSlicer = normalizeNextPrintSlicer(slicer);
  localStorage.setItem(NEXT_PRINT_SLICER_KEY, nextPrintSlicer);
  updateStartNextPrintBtn();
}

function updateStartNextPrintBtn(todoCount = files.filter((f) => isTodoItem(f.id)).length) {
  const btn = $('startNextPrintBtn');
  const wrap = $('startNextPrintSplit');
  const badge = $('startNextPrintBadge');
  const chevron = $('startNextPrintChevron');
  if (!btn) return;
  const slicer = getNextPrintSlicer();
  const slicerLabel = slicer === 'prusa' ? 'PrusaSlicer' : 'Bambu Studio';
  const canStart = isTauri && !!rootPath && todoCount > 0;
  btn.disabled = !canStart;
  if (chevron) chevron.disabled = !canStart;
  if (wrap) wrap.dataset.slicer = slicer;
  if (badge) badge.textContent = slicer === 'prusa' ? 'P' : 'B';
  btn.title = !isTauri
    ? 'Requires the desktop app'
    : !rootPath
      ? 'Choose a library folder first'
      : todoCount === 0
        ? 'No models in To print'
        : `Open newest of ${todoCount} To-print model${todoCount === 1 ? '' : 's'} in ${slicerLabel}`;
  if (chevron) {
    chevron.title = canStart
      ? 'Choose slicer and start'
      : btn.title;
  }
}
```

**Step 4: Update `startNextPrint`**

```javascript
async function startNextPrint(slicer = getNextPrintSlicer()) {
  if (!isTauri || !rootPath) {
    alert('Start next print is available in the desktop app with a library folder selected.');
    return;
  }
  const next = getNextPrintFile();
  if (!next) {
    alert('Nothing in To print. Add a model to the print queue first.');
    return;
  }
  const chosen = normalizeNextPrintSlicer(slicer);
  await revealFileInLibrary(next.id);
  if (chosen === 'prusa') await openInPrusaSlicer(next.id);
  else await openInBambuStudio(next.id);
}
```

**Step 5: Commit (if git usable)**

```bash
git add src/main.js
git commit -m "$(cat <<'EOF'
feat: add next-print slicer preference helpers

EOF
)"
```

---

### Task 2: Split button markup + CSS

**TDD scenario:** Trivial/UI — judgment

**Files:**
- Modify: `index.html` (styles near `#startNextPrintBtn`, markup in `.header-actions`)

**Step 1: Replace the lone button with a split control**

```html
<div class="split-btn" id="startNextPrintSplit" data-slicer="bambu">
  <button type="button" id="startNextPrintBtn" title="Open the newest To-print model in Bambu Studio" disabled>
    <span class="split-btn-badge" id="startNextPrintBadge" aria-hidden="true">B</span>
    <span class="split-btn-label">Start next print</span>
  </button>
  <button type="button" class="split-btn-chevron" id="startNextPrintChevron" title="Choose slicer and start" aria-label="Choose slicer and start" aria-haspopup="menu" aria-expanded="false" disabled>▾</button>
</div>
```

**Step 2: CSS**

- `.split-btn` inline-flex, shared border-radius (left primary, right chevron)
- Move existing green styles to `[data-slicer="bambu"] #startNextPrintBtn` / chevron
- Add Prusa orange/amber for `[data-slicer="prusa"]` (+ light theme)
- `.split-btn-badge`: small pill on the primary button (font-weight bold, ~1.1rem min size)
- Chevron: narrower sibling button, same accent family, left border divider
- Disabled opacity consistent with other header buttons
- Ensure `-webkit-app-region: no-drag` still applies (already on `.header-actions` in Tauri)

**Step 3: Visual spot-check**

Open `index.html` styles in editor; confirm no broken selectors left targeting bare `#startNextPrintBtn` background without `data-slicer`.

**Step 4: Commit**

```bash
git add index.html
git commit -m "$(cat <<'EOF'
feat: add Start next print split button chrome

EOF
)"
```

---

### Task 3: Chevron menu + click wiring

**TDD scenario:** UI wiring — judgment; verify manually

**Files:**
- Modify: `src/main.js` (init near `$('startNextPrintBtn').onclick`)
- Optionally reuse `#contextMenu` / `showContextMenuAt` **or** a tiny dedicated popover under the chevron

**Preferred menu approach:** Reuse `showContextMenuAt(x, y, items)` with two actions — least new UI.

**Step 1: Primary click**

```javascript
$('startNextPrintBtn').onclick = () => startNextPrint();
```

**Step 2: Chevron opens menu**

```javascript
$('startNextPrintChevron')?.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.currentTarget.disabled) return;
  const rect = e.currentTarget.getBoundingClientRect();
  e.currentTarget.setAttribute('aria-expanded', 'true');
  showContextMenuAt(rect.left, rect.bottom + 4, [
    {
      label: 'Start in Bambu Studio',
      action: async () => {
        setNextPrintSlicer('bambu');
        await startNextPrint('bambu');
      },
    },
    {
      label: 'Start in PrusaSlicer',
      action: async () => {
        setNextPrintSlicer('prusa');
        await startNextPrint('prusa');
      },
    },
  ]);
});
```

**Step 3: Reset `aria-expanded` when menu hides**

In `hideContextMenu`, also:

```javascript
$('startNextPrintChevron')?.setAttribute('aria-expanded', 'false');
```

**Step 4: Call `updateStartNextPrintBtn()` once during init** so badge/`data-slicer` match stored preference before first count update.

**Step 5: Commit**

```bash
git add src/main.js
git commit -m "$(cat <<'EOF'
feat: wire Start next print split menu to Bambu/Prusa

EOF
)"
```

---

### Task 4: README + verification

**TDD scenario:** Verification before completion

**Files:**
- Modify: `README.md` (Features list)

**Step 1: README bullet**

Update the Start next print line to mention the split control / Bambu vs Prusa preference.

**Step 2: Automated**

```bash
cd /workspace && node --check src/main.js
cd /workspace && npm run build
```

Expected: exit 0 both.

**Step 3: Manual (`npm run tauri dev` on a machine with GUI)**

1. Default → green + B; primary opens Bambu  
2. Chevron → Prusa → orange + P; file opens in Prusa  
3. Restart → still Prusa  
4. Empty queue → primary + chevron disabled  
5. Outside click closes menu  

**Step 4: Commit**

```bash
git add README.md
git commit -m "$(cat <<'EOF'
docs: note Start next print slicer split control

EOF
)"
```

---

## Out of scope (do not implement)

- Cmd+click toggle
- Settings page preferred slicer
- Changing modal Open-in buttons
- Multi-file start next print
