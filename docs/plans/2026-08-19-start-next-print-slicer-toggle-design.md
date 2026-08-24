# Start next print slicer toggle — Design

Date: 2026-08-19

## Problem

**Start next print** always opens the newest To-print model in Bambu Studio. Users who also use PrusaSlicer want a quick way to choose which slicer that button targets, with a clear visual of the active choice.

## Goals

- Split control on the header **Start next print** button
- **Primary** click: start next print in the **saved** preferred slicer
- **Chevron menu**: **Start in Bambu Studio** / **Start in PrusaSlicer** — choosing one **starts immediately** and **remembers** that slicer
- Persist preference across restarts (`localStorage`)
- Show **color + letter badge** (`B` green for Bambu, `P` orange/amber for Prusa)
- Keep existing disable rules (Tauri + library folder + ≥1 To-print)

## Non-goals

- Cmd/Ctrl+click toggle (split menu is the switcher)
- Changing modal “Open in Bambu / Prusa” buttons
- Preferred-slicer setting elsewhere in Settings
- Opening multiple To-print items at once

## Approach

Single split button: primary action uses persisted slicer; chevron menu both switches preference and starts the print.

## Flow

1. On load, read `stl-library-next-print-slicer` (`bambu` | `prusa`, default `bambu`).
2. Apply `data-slicer` on the split control → CSS color + badge letter + title text.
3. Primary click → `getNextPrintFile()` → reveal in library → open in preferred slicer.
4. Chevron → show menu with two items.
5. Menu item → save preference → refresh badge/color → same start path with that slicer.
6. Outside click / Escape closes the menu.

## UI

### Markup

Wrap the existing button in a `.split-btn` (or equivalent):

- Primary: label “Start next print” + badge (`B` / `P`)
- Chevron: opens popover/menu
- Menu: reuse compact menu styles (similar to context menu)

### Visuals

| Slicer | Badge | Accent |
|--------|-------|--------|
| Bambu | B | Existing green (`#8bc45a` family) |
| Prusa | P | Orange/amber |

Light-theme variants for both. Disabled styling unchanged (whole control, including chevron).

### Tooltip

Reflect active slicer, e.g. “Open newest To-print model in Bambu Studio” / “… in PrusaSlicer”. Chevron title: “Choose slicer and start”.

## Persistence

- Key: `stl-library-next-print-slicer`
- Values: `bambu` | `prusa`
- Invalid/missing → `bambu`
- Write on menu selection; primary click does not rewrite (already current)

## Frontend logic

- `getNextPrintSlicer()` / `setNextPrintSlicer(slicer)` + `updateStartNextPrintBtn(...)` updates disabled, title, `data-slicer`, badge text
- `startNextPrint(slicer?)` uses argument or saved preference; calls `openInBambuStudio` / `openInPrusaSlicer`
- Menu handlers: `setNextPrintSlicer` then `startNextPrint(slicer)`

## Error handling

- Same alerts as today when not Tauri / no root / empty queue
- Slicer launch failures: existing open-in-slicer alerts
- Menu open while disabled: no-op

## Verification (manual, Tauri)

1. Primary click with default Bambu → opens in Bambu; green + B
2. Chevron → Start in PrusaSlicer → opens in Prusa; orange + P; preference saved
3. Restart app → still Prusa badge; primary uses Prusa
4. Switch back via menu → Bambu visuals + start
5. Empty To-print → entire split control disabled
6. Browser mode → disabled

## Files likely touched

- `index.html` — split button markup + CSS
- `src/main.js` — preference, start path, menu wiring
- `README.md` — short feature note

## Out of scope for v1

- Cmd+click alternate toggle
- More than two slicers
- Per-model slicer override
