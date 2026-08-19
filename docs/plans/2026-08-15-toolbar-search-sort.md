# Toolbar search + sort (UI)

**Date:** 2026-08-15

## Changes

- Moved search from header into main toolbar, grouped with Sort.
- Removed category/folder intro banners (inbox, todo, spare, fav, duplicates).
- Fixed Sort dropdown: marquee selection intercepted `<select>` mousedown (only excluded `input`). Now excludes `select` / toolbar filter controls.
- Widened search; styled Sort to match search field.
