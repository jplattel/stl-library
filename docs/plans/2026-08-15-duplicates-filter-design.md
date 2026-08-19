# Duplicates Filter Design

**Date:** 2026-08-15

## Summary

Sidebar **Duplicates** filter showing exact content duplicates (SHA-256) and same-name “possible” duplicates across folders. Background hashing with IndexedDB cache; no progress banner. Also fix Bambu Studio launch via bundle ID / URL schemes.

## Detection

1. **Exact:** same SHA-256 of file bytes (only hash files whose size appears ≥2 times).
2. **Possible:** same filename (case-insensitive) in different folders, not already exact-matches of each other.

## UI

- Sidebar under Categories: “Duplicates” + count of files in any group.
- Flat grouped list (no folder cards): group headers + model cards.
- Badges: Exact / Possible.
- No hashing progress banner.
- Empty: “No duplicates found”.

## Hashing

- After scan, background queue (2–3 concurrent).
- Cache keyed by path + size + modifiedMs in IndexedDB `hashes` store.
- Desktop: Tauri `hash_stl_file`; browser: Web Crypto.
- Re-render Duplicates view when cache updates.

## Bambu launch (bundled with this work)

Try bundle ID `com.bambulab.bambu-studio`, `BambuStudio` / `Bambu Studio` app names, then URL schemes (`bambustudioopen://` on macOS, `bambustudio://open?file=` elsewhere).

## Approved by user

- Detection: hash + same-name possibles
- UI: single sidebar filter, visual groups
- Hashing: background + cache, no progress banner
- Include Bambu fix in same pass
