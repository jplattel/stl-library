
import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { createThumbnailPool } from './thumbnail-pool.js';

const isTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window;

let notificationApi = null;
if (isTauri) {
  notificationApi = import('@tauri-apps/plugin-notification');
}

    // ── State ──────────────────────────────────────────────────────────────
    const DB_NAME = 'stl-library';
    const DB_VERSION = 2;
    const THUMB_SIZE = 256;
    const FOLDER_PREVIEW_MAX = 6;
    const LIST_FOLDER_PREVIEW_MAX = 5;
    const FOLDER_MINI_THUMB = 96;
    const THEME_KEY = 'stl-library-theme';
    const WATCH_SETTINGS_KEY = 'watchSettings';
    const SIDEBAR_LAYOUT_KEY = 'sidebarLayout';
    const SIDEBAR_COLLAPSED_KEY = 'stl-library-sidebar-collapsed';
    const SORT_KEY = 'stl-library-sort';
    const SORT_PREFS_KEY = 'stl-library-sort-prefs';
    const VIEW_KEY = 'stl-library-view';
    const NEXT_PRINT_SLICER_KEY = 'stl-library-next-print-slicer';
    const NEXT_PRINT_SLICERS = ['bambu', 'prusa'];
    const SORT_OPTIONS = {
      'created-desc': 'Newest first',
      'created-asc': 'Oldest first',
      'name-asc': 'Name A–Z',
      'name-desc': 'Name Z–A',
      'size-desc': 'Largest',
      'size-asc': 'Smallest',
    };
    const DEFAULT_SORT_MODE = (() => {
      const saved = localStorage.getItem(SORT_KEY);
      return saved && SORT_OPTIONS[saved] ? saved : 'created-desc';
    })();
    const DEFAULT_SIDEBAR_LAYOUT = {
      sections: [
        { id: 'inbox', visible: true },
        { id: 'lists', visible: true },
        { id: 'categories', visible: true },
        { id: 'tags', visible: true },
        { id: 'groups', visible: false },
      ],
      lists: [
        { id: 'todo', visible: true },
        { id: 'spare', visible: true },
        { id: 'favorite', visible: true },
      ],
    };
    const SIDEBAR_SECTION_LABELS = {
      inbox: 'Inbox',
      lists: 'Lists',
      categories: 'Categories',
      tags: 'Tags',
      groups: 'Groups',
    };
    const SIDEBAR_LIST_LABELS = {
      todo: 'To print',
      spare: 'Spare time',
      favorite: 'Favorites',
    };
    const CATEGORIES = [
      { value: '', label: 'Uncategorized' },
      { value: 'printed', label: 'Printed' },
      { value: 'wip', label: 'Work in progress' },
      { value: 'archive', label: 'Archive' },
      { value: 'favorite', label: 'Favorite' },
    ];

    /** @type {FileSystemDirectoryHandle | null} */
    let rootHandle = null;
    /** @type {string | null} */
    let rootPath = null;
    /** @type {Array<{id: string, name: string, path: string, size: number, handle?: FileSystemFileHandle}>} */
    let files = [];
    /** @type {Record<string, {category: string, tags: string[], notes?: string, filament?: string, layerHeight?: string, sourceUrl?: string, printLog?: string[]}>} */
    let metadata = {};
    /** @type {Record<string, { tags: string[] }>} */
    let folderMetadata = {};
    /** @type {Set<string>} */
    let allTags = new Set();
    let activeCategory = 'all';
    /** @type {string | null} */
    let triageFocusId = null;
    /** @type {string | null} */
    let activeTag = null;
    let searchQuery = '';
    /** @type {string | null} null = all folders, '' = root only, else prefix */
    let activePathPrefix = null;
    /** @type {Map<string, HTMLElement>} */
    const cardElements = new Map();
    let gridLayoutKey = '';
    let textFilterTimer = null;
    const TEXT_FILTER_DELAY = 120;
    /** @type {string | null} */
    let openFileId = null;
    let openFolderKey = null;
    /** @type {typeof files | null} */
    let openFolderFiles = null;
    let modalLoadToken = 0;

    function normalizeFile(file) {
      const createdMs = Number(file.created_ms ?? file.createdMs ?? file.lastModified ?? 0) || 0;
      const modifiedMs = Number(file.modified_ms ?? file.modifiedMs ?? createdMs) || 0;
      return {
        ...file,
        createdMs,
        modifiedMs,
        nameLower: file.name.toLowerCase(),
        pathLower: file.path.toLowerCase(),
      };
    }

    function fileAddedMs(file) {
      const importedAt = Number(getMeta(file?.id).importedAt);
      if (importedAt > 0) return importedAt;
      return file?.createdMs || 0;
    }

    function compareFiles(a, b) {
      switch (sortMode) {
        case 'created-asc':
          return (fileAddedMs(a) - fileAddedMs(b)) || a.name.localeCompare(b.name);
        case 'name-asc':
          return a.name.localeCompare(b.name);
        case 'name-desc':
          return b.name.localeCompare(a.name);
        case 'size-desc':
          return (b.size - a.size) || a.name.localeCompare(b.name);
        case 'size-asc':
          return (a.size - b.size) || a.name.localeCompare(b.name);
        case 'created-desc':
        default:
          return (fileAddedMs(b) - fileAddedMs(a)) || a.name.localeCompare(b.name);
      }
    }

    function sortFileList(list) {
      return [...list].sort(compareFiles);
    }

    function folderSortKey(group) {
      if (sortMode.startsWith('created')) {
        const times = group.files.map((f) => fileAddedMs(f));
        return sortMode === 'created-asc' ? Math.min(...times) : Math.max(...times);
      }
      if (sortMode.startsWith('size')) {
        const total = group.files.reduce((sum, f) => sum + (f.size || 0), 0);
        return total;
      }
      return group.label.toLowerCase();
    }

    function compareFolders(a, b) {
      if (sortMode.startsWith('name')) {
        return sortMode === 'name-desc'
          ? b.label.localeCompare(a.label)
          : a.label.localeCompare(b.label);
      }
      if (sortMode.startsWith('size')) {
        const diff = folderSortKey(a) - folderSortKey(b);
        return sortMode === 'size-desc' ? -diff || a.label.localeCompare(b.label) : diff || a.label.localeCompare(b.label);
      }
      // created
      const diff = folderSortKey(a) - folderSortKey(b);
      return sortMode === 'created-asc'
        ? diff || a.label.localeCompare(b.label)
        : -diff || a.label.localeCompare(b.label);
    }

    function levelEntryName(entry) {
      return entry.kind === 'folder' ? entry.group.label : entry.file.name;
    }

    function levelEntrySortValue(entry) {
      if (entry.kind === 'folder') return folderSortKey(entry.group);
      if (sortMode.startsWith('size')) return entry.file.size || 0;
      return fileAddedMs(entry.file);
    }

    function compareLevelEntries(a, b) {
      const nameA = levelEntryName(a);
      const nameB = levelEntryName(b);
      switch (sortMode) {
        case 'name-asc':
          return nameA.localeCompare(nameB);
        case 'name-desc':
          return nameB.localeCompare(nameA);
        case 'created-asc':
        case 'size-asc':
          return (levelEntrySortValue(a) - levelEntrySortValue(b)) || nameA.localeCompare(nameB);
        default:
          return (levelEntrySortValue(b) - levelEntrySortValue(a)) || nameA.localeCompare(nameB);
      }
    }

    function orderLevelEntries(childFolders, directFiles) {
      const entries = [
        ...childFolders.map((group) => ({ kind: 'folder', group })),
        ...directFiles.map((file) => ({ kind: 'file', file })),
      ];
      return foldersOnTop ? entries : entries.sort(compareLevelEntries);
    }

    function readSortPrefsMap() {
      try {
        const parsed = JSON.parse(localStorage.getItem(SORT_PREFS_KEY) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }

    function getSortViewKey() {
      return `${viewMode}\0${activeCategory}\0${activeTag ?? ''}`;
    }

    function sortPrefForCurrentView() {
      const value = sortPrefsMap[getSortViewKey()];
      if (!value || typeof value !== 'object' || !SORT_OPTIONS[value.mode]) {
        return { mode: DEFAULT_SORT_MODE, foldersOnTop: true };
      }
      return { mode: value.mode, foldersOnTop: value.foldersOnTop !== false };
    }

    function persistCurrentSortPrefs() {
      sortPrefsMap[getSortViewKey()] = { mode: sortMode, foldersOnTop };
      localStorage.setItem(SORT_PREFS_KEY, JSON.stringify(sortPrefsMap));
    }

    function syncSortControls() {
      const select = $('sortSelect');
      if (select && select.value !== sortMode) select.value = sortMode;
      const checkbox = $('foldersOnTop');
      if (checkbox && checkbox.checked !== foldersOnTop) checkbox.checked = foldersOnTop;
    }

    function adoptSortPrefsForCurrentView() {
      const pref = sortPrefForCurrentView();
      sortMode = pref.mode;
      foldersOnTop = pref.foldersOnTop;
      syncSortControls();
    }

    function rebuildAfterSortChange() {
      invalidateDuplicateIndex();
      cardElements.clear();
      gridLayoutKey = '';
      renderGrid();
    }

    function setSortMode(mode) {
      if (!SORT_OPTIONS[mode] || sortMode === mode) return;
      sortMode = mode;
      persistCurrentSortPrefs();
      syncSortControls();
      rebuildAfterSortChange();
    }

    function setFoldersOnTop(enabled) {
      const next = !!enabled;
      if (foldersOnTop === next) return;
      foldersOnTop = next;
      persistCurrentSortPrefs();
      syncSortControls();
      rebuildAfterSortChange();
    }

    function updateViewToggle() {
      const gridBtn = $('viewGridBtn');
      const listBtn = $('viewListBtn');
      if (!gridBtn || !listBtn) return;
      const isList = viewMode === 'list';
      gridBtn.classList.toggle('active', !isList);
      listBtn.classList.toggle('active', isList);
      gridBtn.setAttribute('aria-pressed', String(!isList));
      listBtn.setAttribute('aria-pressed', String(isList));
    }

    function setViewMode(mode) {
      if (mode !== 'grid' && mode !== 'list') return;
      if (viewMode === mode) return;
      viewMode = mode;
      localStorage.setItem(VIEW_KEY, mode);
      adoptSortPrefsForCurrentView();
      updateViewToggle();
      cardElements.clear();
      gridLayoutKey = '';
      renderGrid();
    }

    function applyGridViewClasses({ grouped = false, duplicates = false } = {}) {
      const isList = viewMode === 'list';
      grid.classList.toggle('list-view', isList);
      grid.classList.toggle('folder-cards-grid', !isList && grouped);
      grid.classList.toggle('model-cards-grid', !isList && !grouped);
      grid.classList.toggle('duplicates-grid', duplicates);
    }

    function folderPreviewCount(groupFiles) {
      if (viewMode === 'list') return Math.min(groupFiles.length, LIST_FOLDER_PREVIEW_MAX);
      if (groupFiles.length > FOLDER_PREVIEW_MAX) return FOLDER_PREVIEW_MAX - 1;
      return Math.min(groupFiles.length, FOLDER_PREVIEW_MAX);
    }

    function getLayoutKey() {
      return `${activeCategory}\0${activeTag ?? ''}\0${activePathPrefix ?? '∅'}\0${sortMode}\0${foldersOnTop ? '1' : '0'}\0${viewMode}`;
    }

    let db = null;
    let modalScene = null;
    let modalRenderer = null;
    let modalCamera = null;
    let modalControls = null;
    let modalControlsChange = null;
    let modalAnimId = null;
    let modalMesh = null;
    let modalGrid = null;
    let modalLights = null;
    let themeSwapFrame = 0;
    let thumbPool = null;
    /** @type {Set<string>} */
    const selectedIds = new Set();
    /** @type {string | null} */
    let selectionAnchor = null;
    let marqueeActive = false;
    /** @type {string[] | null} */
    let currentDragIds = null;
    /** @type {{ watchPath: string, enabled: boolean }} */
    let watchSettings = { watchPath: '', enabled: false };
    /** @type {typeof DEFAULT_SIDEBAR_LAYOUT} */
    let sidebarLayout = structuredClone(DEFAULT_SIDEBAR_LAYOUT);
    let sidebarCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    let sortPrefsMap = readSortPrefsMap();
    let viewMode = localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid';
    let { mode: sortMode, foldersOnTop } = sortPrefForCurrentView();
    let nextPrintSlicer = normalizeNextPrintSlicer(localStorage.getItem(NEXT_PRINT_SLICER_KEY));
    let importToastTimer = null;
    let actionToastTimer = null;

    function normalizeNextPrintSlicer(value) {
      return NEXT_PRINT_SLICERS.includes(value) ? value : 'bambu';
    }

    function getNextPrintSlicer() {
      return nextPrintSlicer;
    }

    function setNextPrintSlicer(slicer) {
      nextPrintSlicer = normalizeNextPrintSlicer(slicer);
      localStorage.setItem(NEXT_PRINT_SLICER_KEY, nextPrintSlicer);
      updateStartNextPrintBtn();
    }
    /** @type {string[]} */
    let pendingImportPaths = [];
    let pendingImportFlushTimer = null;
    /** @type {string[]} */
    let recentImportIds = [];
    let importFlashTimer = null;
    /** @type {Map<string, string>} file id → sha256 hex */
    let hashById = new Map();
    let hashJobToken = 0;
    /** @type {ReturnType<typeof buildDuplicateIndex> | null} */
    let duplicateIndexCache = null;

    // ── IndexedDB ─────────────────────────────────────────────────────────
    function openDB() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const database = e.target.result;
          if (!database.objectStoreNames.contains('thumbnails')) {
            database.createObjectStore('thumbnails');
          }
          if (!database.objectStoreNames.contains('meta')) {
            database.createObjectStore('meta');
          }
          if (!database.objectStoreNames.contains('hashes')) {
            database.createObjectStore('hashes');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    async function dbGet(store, key) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    async function dbSet(store, key, value) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async function dbDelete(store, key) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async function dbGetAllKeys(store) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    }

    function invalidateDuplicateIndex() {
      duplicateIndexCache = null;
    }

    function bytesToHex(buf) {
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function hashFileContent(file) {
      if (isTauri && rootPath) {
        return invoke('hash_stl_file', { root: rootPath, relativePath: file.path });
      }
      const ab = await loadSTLArrayBuffer(file);
      const digest = await crypto.subtle.digest('SHA-256', ab);
      return bytesToHex(digest);
    }

    async function loadHashCacheForFiles(fileList) {
      hashById = new Map();
      if (!db) return;
      await Promise.all(fileList.map(async (f) => {
        try {
          const entry = await dbGet('hashes', f.id);
          if (
            entry
            && entry.hash
            && entry.size === f.size
            && Number(entry.modifiedMs || 0) === Number(f.modifiedMs || 0)
          ) {
            hashById.set(f.id, entry.hash);
          }
        } catch {
          /* ignore */
        }
      }));
      invalidateDuplicateIndex();
    }

    async function storeFileHash(file, hash) {
      hashById.set(file.id, hash);
      invalidateDuplicateIndex();
      if (!db) return;
      try {
        await dbSet('hashes', file.id, {
          hash,
          size: file.size,
          modifiedMs: file.modifiedMs || 0,
        });
      } catch (err) {
        console.warn('Could not cache hash:', err);
      }
    }

    function buildDuplicateIndex() {
      if (duplicateIndexCache) return duplicateIndexCache;

      /** @type {Map<string, typeof files>} */
      const byHash = new Map();
      for (const f of files) {
        const hash = hashById.get(f.id);
        if (!hash) continue;
        if (!byHash.has(hash)) byHash.set(hash, []);
        byHash.get(hash).push(f);
      }

      const exactGroups = [...byHash.entries()]
        .filter(([, group]) => group.length >= 2)
        .map(([hash, group]) => ({
          kind: 'exact',
          key: hash,
          files: sortFileList(group),
        }));

      const exactPair = new Set();
      for (const g of exactGroups) {
        for (let i = 0; i < g.files.length; i++) {
          for (let j = i + 1; j < g.files.length; j++) {
            exactPair.add(`${g.files[i].id}\0${g.files[j].id}`);
            exactPair.add(`${g.files[j].id}\0${g.files[i].id}`);
          }
        }
      }

      /** @type {Map<string, typeof files>} */
      const byName = new Map();
      for (const f of files) {
        if (!byName.has(f.nameLower)) byName.set(f.nameLower, []);
        byName.get(f.nameLower).push(f);
      }

      const possibleGroups = [];
      for (const [nameLower, group] of byName) {
        if (group.length < 2) continue;
        const folders = new Set(group.map((f) => getDirname(f.path)));
        if (folders.size < 2) continue;

        // Keep files that have at least one same-name counterpart that is not an exact match
        const kept = group.filter((f) => group.some((other) => {
          if (other.id === f.id) return false;
          if (getDirname(other.path) === getDirname(f.path)) return false;
          return !exactPair.has(`${f.id}\0${other.id}`);
        }));
        if (kept.length < 2) continue;
        const keptFolders = new Set(kept.map((f) => getDirname(f.path)));
        if (keptFolders.size < 2) continue;

        possibleGroups.push({
          kind: 'possible',
          key: nameLower,
          files: sortFileList(kept),
        });
      }

      const memberIds = new Set();
      for (const g of exactGroups) g.files.forEach((f) => memberIds.add(f.id));
      for (const g of possibleGroups) g.files.forEach((f) => memberIds.add(f.id));

      const groups = [
        ...exactGroups.sort((a, b) => b.files.length - a.files.length || a.key.localeCompare(b.key)),
        ...possibleGroups.sort((a, b) => b.files.length - a.files.length || a.key.localeCompare(b.key)),
      ];

      duplicateIndexCache = { groups, memberIds, exactGroups, possibleGroups };
      return duplicateIndexCache;
    }

    function getDuplicateKind(fileId) {
      const idx = buildDuplicateIndex();
      if (idx.exactGroups.some((g) => g.files.some((f) => f.id === fileId))) return 'exact';
      if (idx.possibleGroups.some((g) => g.files.some((f) => f.id === fileId))) return 'possible';
      return null;
    }

    async function scheduleDuplicateHashing(fileList) {
      const token = ++hashJobToken;
      const bySize = new Map();
      for (const f of fileList) {
        if (!bySize.has(f.size)) bySize.set(f.size, []);
        bySize.get(f.size).push(f);
      }
      const queue = [];
      for (const group of bySize.values()) {
        if (group.length < 2) continue;
        for (const f of group) {
          if (hashById.has(f.id)) continue;
          queue.push(f);
        }
      }
      if (!queue.length) {
        updateCounts();
        if (activeCategory === 'duplicates') renderGrid();
        return;
      }

      const concurrency = 3;
      let cursor = 0;
      async function worker() {
        while (cursor < queue.length) {
          if (token !== hashJobToken) return;
          const idx = cursor++;
          const file = queue[idx];
          try {
            const hash = await hashFileContent(file);
            if (token !== hashJobToken) return;
            await storeFileHash(file, hash);
            if (activeCategory === 'duplicates') {
              updateCounts();
              renderGrid();
            } else {
              updateCounts();
            }
          } catch (err) {
            console.warn('Hash failed for', file.path, err);
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
    }

    async function loadPersistedMeta() {
      const saved = await dbGet('meta', 'library');
      if (saved) {
        metadata = saved.metadata || {};
        folderMetadata = saved.folderMetadata || {};
        allTags = new Set(saved.allTags || []);
      }
    }

    async function saveRootHandle(handle) {
      await dbSet('meta', 'rootHandle', handle);
      await dbSet('meta', 'lastFolder', handle.name);
    }

    async function saveRootPath(path) {
      await dbSet('meta', 'rootPath', path);
      const label = path.split(/[/\\]/).filter(Boolean).pop() || path;
      await dbSet('meta', 'lastFolder', label);
    }

    function folderLabel() {
      if (isTauri && rootPath) {
        return rootPath.split(/[/\\]/).filter(Boolean).pop() || rootPath;
      }
      if (rootHandle) return rootHandle.name;
      return '';
    }

    function setFolderDisplay() {
      updateLibraryControls();
    }

    function updateLibraryControls({ scanning = false } = {}) {
      const hasFolder = !!(rootPath || rootHandle);
      const pathEl = $('libraryFolderPath');
      const changeBtn = $('changeLibraryBtn');
      const rescan = $('rescanLibraryBtn');
      if (pathEl) {
        const full = rootPath || folderLabel() || '';
        pathEl.textContent = hasFolder ? (full || 'Library folder') : 'No library folder selected';
        pathEl.title = full;
      }
      if (changeBtn) {
        changeBtn.disabled = scanning;
        changeBtn.textContent = hasFolder ? 'Change folder' : 'Choose folder';
      }
      if (rescan) {
        rescan.disabled = scanning || !hasFolder;
        rescan.textContent = scanning ? 'Scanning…' : 'Rescan';
      }
    }

    async function ensureReadPermission(handle) {
      const opts = { mode: 'read' };
      if ((await handle.queryPermission(opts)) === 'granted') return true;
      if ((await handle.requestPermission(opts)) === 'granted') return true;
      return false;
    }

    async function saveMeta() {
      await dbSet('meta', 'library', {
        metadata,
        folderMetadata,
        allTags: [...allTags],
      });
    }

    // ── DOM refs ──────────────────────────────────────────────────────────
    const $ = (id) => document.getElementById(id);
    const pickFolderBtn2 = $('pickFolderBtn2');
    const grid = $('grid');
    const emptyState = $('emptyState');
    const INITIAL_EMPTY_HTML = emptyState.innerHTML;
    const searchInput = $('searchInput');
    const pathFilters = $('pathFilters');
    const stats = $('stats');
    const modal = $('modal');
    const modalTitle = $('modalTitle');
    const modalViewport = $('modalViewport');
    const modalCategory = $('modalCategory');
    const modalTags = $('modalTags');
    const modalTagInput = $('modalTagInput');
    const tagFilters = $('tagFilters');
    const newTagInput = $('newTagInput');
    const unsupportedBanner = $('unsupportedBanner');
    const themeToggle = $('themeToggle');
    const contextMenu = $('contextMenu');
    const contextMenuList = $('contextMenuList');
    const settingsModal = $('settingsModal');
    const shortcutsModal = $('shortcutsModal');
    const watchFolderPath = $('watchFolderPath');
    const watchStatus = $('watchStatus');
    const importToast = $('importToast');
    const importToastText = $('importToastText');
    const importToastTitle = $('importToastTitle');
    let appReady = false;

    function setAppLoading(message) {
      const el = $('appLoading');
      const text = $('appLoadingText');
      if (!el) return;
      if (message && text) text.textContent = message;
      el.hidden = false;
      el.setAttribute('aria-busy', 'true');
    }

    function hideAppLoading() {
      const el = $('appLoading');
      if (!el) return;
      el.hidden = true;
      el.setAttribute('aria-busy', 'false');
      appReady = true;
    }

    const PREVIEW_STYLE = {
      light: {
        background: 0xe4e8f0,
        mesh: 0x6c9eff,
        gridCenter: 0xb4bcc8,
        grid: 0xc5cad4,
        ambient: 0.55,
        key: 0.85,
        fill: 0.35,
        fillColor: 0x88aaff,
        rim: 0,
        hemi: 0.2,
        metalness: 0.15,
        roughness: 0.55,
        emissive: 0x000000,
        emissiveIntensity: 0,
      },
      dark: {
        background: 0x161618,
        mesh: 0xe5e5ea,
        gridCenter: 0x636366,
        grid: 0x3a3a3c,
        ambient: 0.38,
        key: 1.05,
        fill: 0.42,
        fillColor: 0xd1d1d6,
        rim: 0.35,
        hemi: 0.28,
        metalness: 0.08,
        roughness: 0.46,
        emissive: 0x000000,
        emissiveIntensity: 0,
      },
    };

    function currentTheme() {
      return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    }

    function getPreviewStyle() {
      return PREVIEW_STYLE[currentTheme()];
    }

    function createPreviewLights(scene) {
      const ambient = new THREE.AmbientLight(0xffffff);
      const key = new THREE.DirectionalLight(0xffffff);
      key.position.set(6, 10, 8);
      const fill = new THREE.DirectionalLight(0xffffff);
      fill.position.set(-5, 3, -4);
      const rim = new THREE.DirectionalLight(0xf2f6ff);
      rim.position.set(-3, 5, -9);
      const hemi = new THREE.HemisphereLight(0xe8f0ff, 0x161c28);
      scene.add(ambient, key, fill, rim, hemi);
      return { ambient, key, fill, rim, hemi };
    }

    function applyPreviewLights(scene, style, existing) {
      const lights = existing || createPreviewLights(scene);
      lights.ambient.intensity = style.ambient;
      lights.key.intensity = style.key;
      lights.fill.intensity = style.fill;
      lights.fill.color.setHex(style.fillColor);
      lights.rim.intensity = style.rim;
      lights.rim.visible = style.rim > 0;
      lights.hemi.intensity = style.hemi;
      return lights;
    }

    function applyMeshStyle(material, style) {
      material.color.setHex(style.mesh);
      material.metalness = style.metalness;
      material.roughness = style.roughness;
      material.emissive.setHex(style.emissive);
      material.emissiveIntensity = style.emissiveIntensity;
    }

    function previewMaterial(style) {
      const material = new THREE.MeshStandardMaterial({ vertexColors: false });
      applyMeshStyle(material, style);
      return material;
    }

    function replacePreviewGrid(scene, style, prev) {
      if (prev) {
        scene.remove(prev);
        prev.geometry?.dispose();
        prev.material?.dispose();
      }
      const grid = new THREE.GridHelper(200, 20, style.gridCenter, style.grid);
      scene.add(grid);
      return grid;
    }

    function applyPreviewTheme() {
      if (!modalScene) return;
      const style = getPreviewStyle();
      modalScene.background = new THREE.Color(style.background);
      if (modalMesh?.material) applyMeshStyle(modalMesh.material, style);
      modalLights = applyPreviewLights(modalScene, style, modalLights);
      modalGrid = replacePreviewGrid(modalScene, style, modalGrid);
      if (modalRenderer && modalCamera) {
        modalRenderer.render(modalScene, modalCamera);
      }
    }

    async function refreshOpenFolderThumbs() {
      if (!modal?.classList.contains('open') || !openFolderKey) return;
      const tiles = [...modalViewport.querySelectorAll('.modal-folder-tile')];
      const token = modalLoadToken;
      for (const tile of tiles) {
        if (token !== modalLoadToken) return;
        const id = tile.getAttribute('data-file-id');
        const img = tile.querySelector('img');
        if (!id || !img) continue;
        try {
          const cached = await dbGet('thumbnails', thumbCacheKey(id));
          if (token !== modalLoadToken) return;
          if (cached) img.src = cached;
        } catch {
          /* keep the previous frame */
        }
      }
    }

    function thumbCacheKey(id) {
      return `${currentTheme()}:3:${id}`;
    }

    // SF Symbols sun.max / moon, drawn to match macOS toolbar weight.
    // The SF Symbols font cannot be embedded in the webview (Apple license + no web API).
    const THEME_ICON_SUN = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4"/>
        <path d="M12 2.8v2.2M12 19v2.2M2.8 12h2.2M19 12h2.2M5.4 5.4l1.55 1.55M17.05 17.05l1.55 1.55M18.6 5.4l-1.55 1.55M6.95 17.05L5.4 18.6"/>
      </svg>`;
    const THEME_ICON_MOON = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M16.6 13.8A6.4 6.4 0 0 1 10.3 5.7 7 7 0 1 0 18.4 15.6a6.2 6.2 0 0 1-1.8-1.8z"/>
      </svg>`;

    function applyTheme(theme) {
      document.documentElement.dataset.theme = theme;
      localStorage.setItem(THEME_KEY, theme);
      if (isTauri) {
        import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme))
          .catch(() => {});
      }
      if (themeToggle) {
        const dark = theme === 'dark';
        themeToggle.innerHTML = dark ? THEME_ICON_SUN : THEME_ICON_MOON;
        const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
        themeToggle.title = label;
        themeToggle.setAttribute('aria-label', label);
      }
      applyPreviewTheme();
      if (!thumbPool) return;
      // Let the CSS theme paint before touching IndexedDB / workers.
      cancelAnimationFrame(themeSwapFrame);
      themeSwapFrame = requestAnimationFrame(() => {
        thumbPool.refreshForTheme(grid, getThumbnailTargets());
        refreshOpenFolderThumbs();
      });
    }

    function initTheme() {
      const saved = localStorage.getItem(THEME_KEY);
      const theme = saved
        || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
      applyTheme(theme);
      themeToggle?.addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
      });
    }

    // ── File System Access ────────────────────────────────────────────────
    const supportsFSA = isTauri || 'showDirectoryPicker' in window;
    if (!supportsFSA) unsupportedBanner.style.display = 'block';

    async function scanDirectory(dirHandle, prefix = '') {
      const results = [];
      for await (const [name, handle] of dirHandle.entries()) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === 'directory') {
          results.push(...await scanDirectory(handle, path));
        } else if (isModelFileName(name)) {
          const file = await handle.getFile();
          results.push({
            id: path,
            name,
            path,
            size: file.size,
            created_ms: file.lastModified || 0,
            modified_ms: file.lastModified || 0,
            handle,
          });
        }
      }
      return results;
    }

    async function pickFolder() {
      if (!supportsFSA) return;
      try {
        if (isTauri) {
          const selected = await open({
            directory: true,
            multiple: false,
            title: 'Choose STL folder',
          });
          if (!selected) return;
          rootPath = selected;
          rootHandle = null;
          await saveRootPath(rootPath);
          setFolderDisplay(folderLabel(), rootPath);
        } else {
          rootHandle = await window.showDirectoryPicker({ mode: 'read' });
          rootPath = null;
          await saveRootHandle(rootHandle);
          setFolderDisplay(rootHandle.name);
        }
        emptyState.innerHTML = INITIAL_EMPTY_HTML;
        $('pickFolderBtn2').onclick = pickFolder;
        closeSettings();
        await scanAndRender();
        await restartWatchIfEnabled();
      } catch (e) {
        if (e.name !== 'AbortError') console.error(e);
      }
    }

    async function reconnectFolder() {
      if (isTauri) {
        const path = await dbGet('meta', 'rootPath');
        if (!path) return pickFolder();
        if (await invoke('folder_exists', { path })) {
          rootPath = path;
          setFolderDisplay(folderLabel(), rootPath);
          emptyState.innerHTML = INITIAL_EMPTY_HTML;
          $('pickFolderBtn2').onclick = pickFolder;
          await scanAndRender();
          await restartWatchIfEnabled();
          return;
        }
        return pickFolder();
      }
      if (!supportsFSA) return;
      const handle = await dbGet('meta', 'rootHandle');
      if (!handle) return pickFolder();
      if (await ensureReadPermission(handle)) {
        rootHandle = handle;
        setFolderDisplay(handle.name);
        emptyState.innerHTML = INITIAL_EMPTY_HTML;
        $('pickFolderBtn2').onclick = pickFolder;
        await scanAndRender();
        return;
      }
      await pickFolder();
    }

    async function tryRestoreFolder() {
      if (isTauri) {
        const path = await dbGet('meta', 'rootPath');
        if (!path) return;
        rootPath = path;
        setFolderDisplay(folderLabel(), rootPath);
        setAppLoading('Opening library…');
        if (await invoke('folder_exists', { path })) {
          await scanAndRender();
          return;
        }
        setFolderDisplay(`${folderLabel()} (missing)`, path);
        emptyState.hidden = false;
        grid.hidden = true;
        emptyState.innerHTML = `
          <h2>Folder not found</h2>
          <p>The saved folder <strong>${folderLabel()}</strong> is no longer available. Choose it again or pick a different folder.</p>
          <button class="primary" id="reconnectBtn">Choose folder</button>
          <button id="pickDifferentBtn">Choose different folder</button>`;
        $('reconnectBtn').onclick = pickFolder;
        $('pickDifferentBtn').onclick = pickFolder;
        return;
      }
      if (!supportsFSA) return;
      const handle = await dbGet('meta', 'rootHandle');
      if (!handle) return;

      rootHandle = handle;
      setFolderDisplay(handle.name);

      if ((await handle.queryPermission({ mode: 'read' })) === 'granted') {
        setAppLoading('Opening library…');
        await scanAndRender();
        return;
      }

      setFolderDisplay(`${handle.name} (reconnect)`, 'Click Reconnect to restore access');
      emptyState.hidden = false;
      grid.hidden = true;
      emptyState.innerHTML = `
        <h2>Welcome back</h2>
        <p>Reconnect to <strong>${handle.name}</strong> to restore your library. Your tags and thumbnails are saved locally.</p>
        <button class="primary" id="reconnectBtn">Reconnect folder</button>
        <button id="pickDifferentBtn">Choose different folder</button>`;
      $('reconnectBtn').onclick = reconnectFolder;
      $('pickDifferentBtn').onclick = pickFolder;
    }

    async function scanAndRender() {
      if (!rootHandle && !rootPath) return;
      updateLibraryControls({ scanning: true });
      if (!appReady) setAppLoading('Scanning models…');
      else {
        emptyState.hidden = false;
        grid.hidden = true;
        emptyState.innerHTML = `
          <div class="app-loading-spinner" style="margin:0 auto 1rem" aria-hidden="true"></div>
          <h2>Scanning library…</h2>
          <p>Reading model files from your folder.</p>`;
      }
      try {
        if (isTauri && rootPath) {
          files = (await invoke('scan_stl_folder', { root: rootPath })).map(normalizeFile);
        } else {
          files = (await scanDirectory(rootHandle)).map(normalizeFile);
        }
        cardElements.clear();
        gridLayoutKey = '';
        searchInput.disabled = false;
        await new Promise((r) => requestAnimationFrame(r));
        emptyState.hidden = files.length > 0;
        grid.hidden = files.length === 0;
        updateCounts();
        renderPathFilters();
        await loadHashCacheForFiles(files);
        scheduleDuplicateHashing(files);
        const inboxCount = files.filter((f) => isInboxItem(f.id)).length;
        // New library contents — cancel stale thumbnail jobs before painting.
        thumbPool?.reset();
        setViewFilter(inboxCount > 0 ? 'inbox' : 'all');
      } finally {
        updateLibraryControls();
      }
    }

    // ── Three.js helpers ──────────────────────────────────────────────────
    function fitCamera(camera, object, margin = 1.3) {
      const box = new THREE.Box3().setFromObject(object);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      const fov = camera.fov * (Math.PI / 180);
      let dist = maxDim / (2 * Math.tan(fov / 2));
      dist *= margin;
      camera.position.set(center.x + dist * 0.6, center.y + dist * 0.5, center.z + dist);
      camera.lookAt(center);
      camera.near = dist / 100;
      camera.far = dist * 100;
      camera.updateProjectionMatrix();
      return center;
    }

    function isModelFileName(name) {
      const lower = String(name || '').toLowerCase();
      return lower.endsWith('.stl') || lower.endsWith('.3mf');
    }

    function is3mfFileName(name) {
      return String(name || '').toLowerCase().endsWith('.3mf');
    }

    const PREVIEW_TRIANGLES_MODAL = 350_000;
    const PREVIEW_TRIANGLES_THUMB = 80_000;

    async function loadSTLArrayBuffer(file, maxTriangles) {
      if (isTauri && rootPath) {
        const bytes = await invoke('read_preview_mesh', {
          root: rootPath,
          relativePath: file.path,
          maxTriangles: maxTriangles ?? null,
        });
        const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
      }
      const handle = file.handle || file;
      const blob = await handle.getFile();
      return blob.arrayBuffer();
    }

    function generateThumbnailsBatch(fullReset = true) {
      if (!thumbPool) return;
      const targets = getThumbnailTargets();
      if (fullReset) {
        // Full reset only after scan / theme change — cancels in-flight work.
        thumbPool.reset();
      }
      // Soft attach for view switches: remaps canvases without cancelling workers.
      thumbPool.refresh(grid, targets);
    }

    function isInsideFolderView() {
      return activePathPrefix !== null;
    }

    function parentOfFolder(folderKey) {
      if (folderKey == null || folderKey === '') return null;
      const i = folderKey.lastIndexOf('/');
      return i === -1 ? null : folderKey.slice(0, i);
    }

    /** Files directly in this folder + immediate child folders (with all descendant files). */
    function getLevelContents(filtered, parentKey) {
      const directFiles = [];
      const folderMap = new Map();

      for (const f of filtered) {
        const dir = getFileFolder(f);

        if (parentKey === null) {
          if (!dir) {
            directFiles.push(f);
          } else {
            const childKey = dir.split('/')[0];
            if (!folderMap.has(childKey)) folderMap.set(childKey, []);
            folderMap.get(childKey).push(f);
          }
          continue;
        }

        if (parentKey === '') {
          if (!dir) directFiles.push(f);
          continue;
        }

        if (dir === parentKey) {
          directFiles.push(f);
        } else if (dir.startsWith(`${parentKey}/`)) {
          const childSeg = dir.slice(parentKey.length + 1).split('/')[0];
          const childKey = `${parentKey}/${childSeg}`;
          if (!folderMap.has(childKey)) folderMap.set(childKey, []);
          folderMap.get(childKey).push(f);
        }
      }

      const childFolders = [...folderMap.entries()]
        .map(([key, groupFiles]) => ({
          key,
          label: key.split('/').pop(),
          pathTitle: key,
          files: groupFiles,
        }))
        .sort(compareFolders)
        .map((group) => ({
          ...group,
          files: sortFileList(group.files),
        }));

      return {
        directFiles: sortFileList(directFiles),
        childFolders,
      };
    }

    function getThumbnailTargets() {
      const filtered = getFilteredFiles();
      if (activeCategory === 'duplicates') return filtered;
      const { directFiles, childFolders } = getLevelContents(filtered, activePathPrefix);
      const targets = [];
      for (const entry of orderLevelEntries(childFolders, directFiles)) {
        if (entry.kind === 'file') {
          targets.push(entry.file);
        } else {
          targets.push(...entry.group.files.slice(0, folderPreviewCount(entry.group.files)));
        }
      }
      return targets;
    }

    function openFolderView(folderKey) {
      activePathPrefix = folderKey;
      renderPathFilters();
      updateFolderNav();
      renderGrid();
    }

    function resetFolderFilter() {
      if (activePathPrefix === null) return;
      activePathPrefix = null;
      renderPathFilters();
      updateFolderNav();
    }

    function closeFolderView() {
      resetFolderFilter();
      renderGrid();
    }

    function goUpFolder() {
      if (activePathPrefix === null) return;
      activePathPrefix = parentOfFolder(activePathPrefix);
      renderPathFilters();
      updateFolderNav();
      renderGrid();
    }

    function updateFolderNav() {
      const btn = $('backToFoldersBtn');
      if (!btn) return;
      btn.hidden = !isInsideFolderView();
      if (!isInsideFolderView()) return;

      const parent = parentOfFolder(activePathPrefix);
      const current = activePathPrefix === '' ? '(root)' : activePathPrefix.split('/').pop();
      if (parent == null) {
        btn.textContent = '← All groups';
        btn.title = `Back from ${current}`;
      } else {
        btn.textContent = `← ${parent.split('/').pop()}`;
        btn.title = `Back to ${parent}`;
      }
    }

    // ── Metadata ──────────────────────────────────────────────────────────
    function defaultMeta() {
      return {
        category: '',
        tags: [],
        notes: '',
        filament: '',
        layerHeight: '',
        sourceUrl: '',
        printLog: [],
      };
    }

    function getMeta(fileId) {
      const stored = metadata[fileId];
      const merged = { ...defaultMeta(), ...(stored || {}) };
      merged.tags = Array.isArray(merged.tags) ? merged.tags : [];
      merged.printLog = Array.isArray(merged.printLog) ? merged.printLog : [];
      return merged;
    }

    const PRINT_TAGS = { todo: 'todo', spare: 'spare' };

    function hasTag(fileId, tag) {
      return getMeta(fileId).tags.includes(tag);
    }

    function togglePrintTag(fileId, tag) {
      const meta = getMeta(fileId);
      const has = meta.tags.includes(tag);
      const tags = has ? meta.tags.filter((t) => t !== tag) : [...meta.tags, tag];
      setMeta(fileId, { tags });
      return !has;
    }

    function printCount(meta) {
      return Array.isArray(meta?.printLog) ? meta.printLog.length : 0;
    }

    function lastPrintedAt(meta) {
      const log = Array.isArray(meta?.printLog) ? meta.printLog : [];
      return log.length ? log[log.length - 1] : null;
    }

    function previousCalendarMonthBounds(now = new Date()) {
      const end = new Date(now.getFullYear(), now.getMonth(), 1);
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      return { start, end };
    }

    function printedInPreviousCalendarMonth(meta) {
      const log = Array.isArray(meta?.printLog) ? meta.printLog : [];
      const { start, end } = previousCalendarMonthBounds();
      const startMs = start.getTime();
      const endMs = end.getTime();
      return log.some((iso) => {
        const ms = Date.parse(iso);
        return !Number.isNaN(ms) && ms >= startMs && ms < endMs;
      });
    }

    function formatPrintDate(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    }

    function formatPrintHistory(meta) {
      const n = printCount(meta);
      if (!n) return '';
      const date = formatPrintDate(lastPrintedAt(meta));
      return date ? `Printed ${n}× · ${date}` : `Printed ${n}×`;
    }

    function recordPrint(fileId) {
      const meta = getMeta(fileId);
      setMeta(fileId, {
        category: 'printed',
        tags: meta.tags.filter((t) => t !== PRINT_TAGS.todo),
        printLog: [...meta.printLog, new Date().toISOString()],
      });
    }

    function markPrinted(fileId) {
      recordPrint(fileId);
    }

    function isInboxItem(fileId) {
      const meta = getMeta(fileId);
      return !meta.category && meta.tags.length === 0;
    }

    // The triage ring marks the model that `j`/`k` and the triage keys act on.
    // It is established on demand (first keyboard use) rather than on render,
    // so a freshly opened Inbox does not look like it has an item selected.
    function ensureTriageFocus() {
      if (activeCategory !== 'inbox') return;
      const list = getFilteredFiles();
      if (list.length === 0) {
        triageFocusId = null;
        return;
      }
      if (!triageFocusId || !list.some((f) => f.id === triageFocusId)) {
        triageFocusId = list[0].id;
      }
    }

    /** Drops the keyboard ring when the user switches to the mouse. */
    function clearTriageFocus() {
      if (!triageFocusId) return;
      triageFocusId = null;
      applyTriageFocusClass();
    }

    function applyTriageFocusClass({ scroll = false } = {}) {
      if (!grid) return;
      grid.querySelectorAll('.card.triage-focus').forEach((el) => {
        el.classList.remove('triage-focus');
      });
      if (activeCategory !== 'inbox' || !triageFocusId) return;
      const card = cardElements.get(triageFocusId);
      if (!card) return;
      card.classList.add('triage-focus');
      if (scroll) card.scrollIntoView({ block: 'nearest' });
    }

    function moveTriageFocus(delta) {
      const list = getFilteredFiles();
      if (list.length === 0) {
        triageFocusId = null;
        applyTriageFocusClass();
        return;
      }
      let idx = list.findIndex((f) => f.id === triageFocusId);
      if (idx < 0) idx = 0;
      else idx = (idx + delta + list.length) % list.length;
      triageFocusId = list[idx].id;
      applyTriageFocusClass({ scroll: true });
    }

    function retainTriageFocusAfterLeave(leavingId) {
      const list = getFilteredFiles();
      const idx = list.findIndex((f) => f.id === leavingId);
      const remaining = list.filter((f) => f.id !== leavingId);
      if (remaining.length === 0) {
        triageFocusId = null;
        return;
      }
      const nextIdx = idx < 0 ? 0 : Math.min(idx, remaining.length - 1);
      triageFocusId = remaining[nextIdx].id;
    }

    function triageApplyCategory(category) {
      ensureTriageFocus();
      const id = triageFocusId;
      if (!id) return;
      if (category) retainTriageFocusAfterLeave(id);
      applyCategoryToFiles([id], category);
      const labels = {
        printed: 'Marked as Printed',
        wip: 'Marked as Work in progress',
        archive: 'Marked as Archive',
        favorite: 'Marked as Favorite',
        '': 'Marked as Uncategorized',
      };
      showActionToast(labels[category] ?? 'Category updated');
    }

    async function triageApplyTag() {
      ensureTriageFocus();
      const id = triageFocusId;
      if (!id) return;
      const tag = await promptTagName();
      if (!tag) return;
      retainTriageFocusAfterLeave(id);
      applyTagToFiles([id], tag);
      if (tag === PRINT_TAGS.todo) showActionToast('Marked as To print');
      else if (tag === PRINT_TAGS.spare) showActionToast('Marked as Spare time');
      else showActionToast(`Tagged “${tag}”`);
    }

    function triageAddPrintTag(tag, message) {
      ensureTriageFocus();
      const id = triageFocusId;
      if (!id) return;
      retainTriageFocusAfterLeave(id);
      applyTagToFiles([id], tag);
      showActionToast(message);
    }

    function handleInboxTriageKey(e) {
      if (activeCategory !== 'inbox') return false;
      if (activeDialogResolve) return false;
      if (modal.classList.contains('open')) return false;
      if (settingsModal.classList.contains('open')) return false;
      if (shortcutsModal?.classList.contains('open')) return false;
      if (!contextMenu.hidden) return false;
      if (e.metaKey || e.ctrlKey || e.altKey) return false;

      const key = e.key;
      if (key === 'j' || key === 'ArrowDown') {
        e.preventDefault();
        moveTriageFocus(1);
        return true;
      }
      if (key === 'k' || key === 'ArrowUp') {
        e.preventDefault();
        moveTriageFocus(-1);
        return true;
      }
      if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
        e.preventDefault();
        ensureTriageFocus();
        if (triageFocusId) openModal(triageFocusId);
        return true;
      }
      if (key === 'p') {
        e.preventDefault();
        triageApplyCategory('printed');
        return true;
      }
      if (key === 'w') {
        e.preventDefault();
        triageApplyCategory('wip');
        return true;
      }
      if (key === 'a') {
        e.preventDefault();
        triageApplyCategory('archive');
        return true;
      }
      if (key === 'f') {
        e.preventDefault();
        triageApplyCategory('favorite');
        return true;
      }
      if (key === 'u') {
        e.preventDefault();
        triageApplyCategory('');
        return true;
      }
      if (key === 'q') {
        e.preventDefault();
        triageAddPrintTag(PRINT_TAGS.todo, 'Marked as To print');
        return true;
      }
      if (key === 'e') {
        e.preventDefault();
        triageAddPrintTag(PRINT_TAGS.spare, 'Marked as Spare time');
        return true;
      }
      if (key === 't') {
        e.preventDefault();
        triageApplyTag();
        return true;
      }
      if (key === 's') {
        e.preventDefault();
        moveTriageFocus(1);
        return true;
      }
      return false;
    }

    function isTodoItem(fileId) {
      return hasTag(fileId, PRINT_TAGS.todo);
    }

    function isSpareItem(fileId) {
      return hasTag(fileId, PRINT_TAGS.spare);
    }

    function isFavoriteItem(fileId) {
      return getMeta(fileId).category === 'favorite';
    }

    function toggleFavorite(fileId) {
      setMeta(fileId, { category: isFavoriteItem(fileId) ? '' : 'favorite' });
    }

    function setViewFilter(category) {
      activeCategory = category;
      document.querySelectorAll('.view-filter').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.category === category);
      });
      resetFolderFilter();
      adoptSortPrefsForCurrentView();
      // Defer heavy grid rebuild so the sidebar highlight paints first.
      showViewLoading();
      requestAnimationFrame(() => {
        try {
          renderGrid();
        } finally {
          hideViewLoading();
        }
      });
    }

    function showViewLoading() {
      const el = $('viewLoading');
      if (!el) return;
      el.hidden = false;
      el.classList.add('visible');
      grid?.classList.add('grid-busy');
    }

    function hideViewLoading() {
      const el = $('viewLoading');
      if (!el) return;
      el.hidden = true;
      el.classList.remove('visible');
      grid?.classList.remove('grid-busy');
    }

    function setMeta(fileId, patch) {
      const current = getMeta(fileId);
      metadata[fileId] = { ...current, ...patch };
      if (patch.tags) {
        patch.tags.forEach((t) => allTags.add(t));
      }
      saveMeta();
      updateCounts();
      renderTagFilters();
      if (activeCategory === 'inbox' && !isInboxItem(fileId)) {
        renderGrid();
      } else if (activeCategory === 'todo' && !isTodoItem(fileId)) {
        renderGrid();
      } else if (activeCategory === 'spare' && !isSpareItem(fileId)) {
        renderGrid();
      } else if (openFileId === fileId) {
        updateModalPrintActions(fileId);
      }
    }

    function setMetaQuiet(fileId, patch) {
      metadata[fileId] = { ...getMeta(fileId), ...patch };
      saveMeta();
    }

    function formatBytes(n) {
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }

    function fileTypeLabel(file) {
      return is3mfFileName(file?.name || file?.path) ? '3MF' : '';
    }

    function formatAddedDate(ms) {
      if (!ms) return '';
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
    }

    function formatAddedTitle(ms) {
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '';
      return `Added ${date.toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })}`;
    }

    function cardDateHtml(file) {
      const ms = fileAddedMs(file);
      const label = formatAddedDate(ms);
      if (!label) return '';
      return `<time class="card-date" datetime="${new Date(ms).toISOString()}" title="${formatAddedTitle(ms)}">${label}</time>`;
    }

    function cardMetaLine(file, { grouped = false } = {}) {
      const dir = grouped ? '' : getDirname(file.path);
      return [dir, fileTypeLabel(file), formatBytes(file.size)].filter(Boolean).join(' · ');
    }

    // ── Filtering & rendering ─────────────────────────────────────────────
    function fileMatchesPathPrefix(file) {
      if (activePathPrefix === null) return true;
      if (activePathPrefix === '') return !file.path.includes('/');
      return file.path.startsWith(`${activePathPrefix}/`) || file.path === activePathPrefix;
    }

    function getDirname(path) {
      const i = path.lastIndexOf('/');
      return i === -1 ? '' : path.slice(0, i);
    }

    function getFileFolder(file) {
      return getDirname(file.path);
    }

    function getFolderMeta(folderKey) {
      return folderMetadata[folderKey] || { tags: [] };
    }

    function setFolderMeta(folderKey, patch) {
      const current = getFolderMeta(folderKey);
      folderMetadata[folderKey] = { ...current, ...patch };
      if (patch.tags) patch.tags.forEach((t) => allTags.add(t));
      saveMeta();
    }

    function groupFilesByFolder(filtered) {
      // Kept for callers that need flat grouping; prefer getLevelContents for browsing.
      const map = new Map();
      for (const f of filtered) {
        const key = getFileFolder(f);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(f);
      }
      return [...map.entries()]
        .sort((a, b) => {
          if (a[0] === '') return -1;
          if (b[0] === '') return 1;
          return a[0].localeCompare(b[0]);
        })
        .map(([key, groupFiles]) => ({
          key,
          label: key === '' ? '(root)' : key.split('/').pop(),
          pathTitle: key === '' ? 'Models in library root' : key,
          files: sortFileList(groupFiles),
        }));
    }

    function addFolderTag(folderKey, groupFiles, tag) {
      if (!tag) return;
      const fm = getFolderMeta(folderKey);
      if (!fm.tags.includes(tag)) {
        setFolderMeta(folderKey, { tags: [...fm.tags, tag] });
      }
      allTags.add(tag);
      for (const f of groupFiles) {
        const meta = getMeta(f.id);
        if (!meta.tags.includes(tag)) {
          metadata[f.id] = { ...meta, tags: [...meta.tags, tag] };
        }
      }
      saveMeta();
      renderTagFilters();
      renderGrid();
    }

    function removeFolderTag(folderKey, groupFiles, tag) {
      const fm = getFolderMeta(folderKey);
      setFolderMeta(folderKey, { tags: fm.tags.filter((t) => t !== tag) });
      for (const f of groupFiles) {
        const meta = getMeta(f.id);
        if (meta.tags.includes(tag)) {
          metadata[f.id] = { ...meta, tags: meta.tags.filter((t) => t !== tag) };
        }
      }
      saveMeta();
      renderGrid();
    }

    function folderPreviewLayoutClass(previewCount, showMore) {
      const cells = previewCount + (showMore ? 1 : 0);
      if (cells <= 1) return 'layout-1';
      if (cells === 2) return 'layout-2';
      if (cells === 3) return 'layout-3';
      if (cells === 4) return 'layout-4';
      if (cells === 5) return 'layout-5';
      return 'layout-6';
    }

    function folderPreviewSlotHtml(f) {
      return `
        <div class="folder-mini-preview">
          <canvas data-thumb-id="${f.id}" width="${FOLDER_MINI_THUMB}" height="${FOLDER_MINI_THUMB}"></canvas>
          <div class="loading" hidden>…</div>
        </div>`;
    }

    function buildFolderPreviewHtml(groupFiles) {
      const previewCount = folderPreviewCount(groupFiles);
      const extra = groupFiles.length - previewCount;
      const moreCell = extra > 0
        ? `<div class="folder-preview-more">+${extra}</div>`
        : '';
      const slots = groupFiles.slice(0, previewCount).map(folderPreviewSlotHtml).join('');

      if (viewMode === 'list') {
        return `<div class="folder-preview-grid">${slots}${moreCell}</div>`;
      }

      const showMore = extra > 0;
      const layoutClass = folderPreviewLayoutClass(previewCount, showMore);
      const cellCount = previewCount + (showMore ? 1 : 0);
      const fillTo = layoutClass === 'layout-4' ? 4
        : layoutClass === 'layout-6' ? 6
        : layoutClass === 'layout-5' ? 5
        : cellCount;
      const emptyCount = Math.max(0, fillTo - cellCount);
      const emptyCells = emptyCount > 0
        ? '<div class="folder-mini-preview folder-mini-empty"></div>'.repeat(emptyCount)
        : '';
      return `<div class="folder-preview-grid ${layoutClass}">${slots}${moreCell}${emptyCells}</div>`;
    }

    function buildFolderCard(group) {
      const { key, label, pathTitle, files: groupFiles } = group;
      const fm = getFolderMeta(key);

      const card = document.createElement('article');
      card.className = 'card folder-card';
      card.dataset.folder = key;

      const tagsHtml = fm.tags.map((t) => `<span class="tag-chip folder-tag" data-tag="${t}">${t} ×</span>`).join('');

      card.innerHTML = `
        ${buildFolderPreviewHtml(groupFiles)}
        <div class="card-body">
          <div class="card-name" title="${pathTitle}">${label}</div>
          <div class="card-meta">${groupFiles.length} model${groupFiles.length !== 1 ? 's' : ''}</div>
          <div class="folder-card-tags">${tagsHtml}</div>
          <div class="folder-card-tag-row">
            <input type="text" class="folder-tag-input" placeholder="Tag group…" maxlength="32" />
            <button type="button" class="folder-tag-add" title="Tag all models in this group">+</button>
          </div>
        </div>`;

      card.querySelectorAll('.folder-tag').forEach((chip) => {
        chip.onclick = (e) => {
          e.stopPropagation();
          removeFolderTag(key, groupFiles, chip.dataset.tag);
        };
      });

      const input = card.querySelector('.folder-tag-input');
      const addBtn = card.querySelector('.folder-tag-add');
      const applyTag = (e) => {
        e?.stopPropagation();
        addFolderTag(key, groupFiles, input.value.trim().toLowerCase());
        input.value = '';
      };
      addBtn.onclick = applyTag;
      input.onclick = (e) => e.stopPropagation();
      input.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') applyTag(e);
      };

      card.addEventListener('click', () => openFolderView(key));
      card.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.folder-card-tag-row, .folder-card-tags, input, button')) return;
        e.preventDefault();
        e.stopPropagation();
        showFolderContextMenu(e.clientX, e.clientY, key, groupFiles);
      });
      attachFolderDrag(card, groupFiles.map((f) => f.id));
      return card;
    }

    function renderDuplicatesGrid(filtered, { resetThumbs = false } = {}) {
      grid.innerHTML = '';
      cardElements.clear();
      applyGridViewClasses({ grouped: false, duplicates: true });

      const allowed = new Set(filtered.map((f) => f.id));
      const idx = buildDuplicateIndex();
      const fragment = document.createDocumentFragment();

      for (const group of idx.groups) {
        const groupFiles = group.files.filter((f) => allowed.has(f.id));
        if (groupFiles.length < 2 && group.kind === 'possible') continue;
        if (groupFiles.length < 1) continue;

        const header = document.createElement('div');
        header.className = 'dupe-group-header' + (group.kind === 'exact' ? ' exact' : ' possible');
        const count = groupFiles.length;
        header.textContent = group.kind === 'exact'
          ? `Exact match · ${count} cop${count === 1 ? 'y' : 'ies'}`
          : `Same name · ${count} location${count === 1 ? '' : 's'}`;
        fragment.appendChild(header);

        for (const f of groupFiles) {
          const card = buildCard(f, { grouped: false });
          cardElements.set(f.id, card);
          fragment.appendChild(card);
        }
      }

      grid.appendChild(fragment);
      generateThumbnailsBatch(resetThumbs);
      applySelectionClasses();
    }

    function renderGroupedGrid(filtered, { reuseCards = false, resetThumbs = false } = {}) {
      if (!reuseCards) {
        grid.innerHTML = '';
      } else {
        grid.replaceChildren();
      }

      applyGridViewClasses({ grouped: true, duplicates: false });

      const fragment = document.createDocumentFragment();
      const { directFiles, childFolders } = getLevelContents(filtered, activePathPrefix);

      for (const entry of orderLevelEntries(childFolders, directFiles)) {
        if (entry.kind === 'folder') {
          fragment.appendChild(buildFolderCard(entry.group));
          continue;
        }
        const f = entry.file;
        let card = cardElements.get(f.id);
        if (!card) {
          card = buildCard(f, { grouped: activePathPrefix !== null });
          cardElements.set(f.id, card);
        }
        fragment.appendChild(card);
      }

      grid.appendChild(fragment);
      generateThumbnailsBatch(resetThumbs);
      applySelectionClasses();
    }

    function buildFolderCounts() {
      const counts = new Map();
      for (const f of files) {
        const dir = getDirname(f.path);
        if (!dir) {
          counts.set('__root__', (counts.get('__root__') || 0) + 1);
          continue;
        }
        const parts = dir.split('/');
        let acc = '';
        for (const part of parts) {
          acc = acc ? `${acc}/${part}` : part;
          counts.set(acc, (counts.get(acc) || 0) + 1);
        }
      }
      return counts;
    }

    function renderPathFilters() {
      const counts = buildFolderCounts();
      const entries = [...counts.entries()].sort((a, b) => {
        if (a[0] === '__root__') return -1;
        if (b[0] === '__root__') return 1;
        return a[0].localeCompare(b[0]);
      });

      pathFilters.innerHTML = '';
      const allBtn = document.createElement('li');
      const allActive = activePathPrefix === null;
      allBtn.innerHTML = `<button class="${allActive ? 'active' : ''}" data-path="__all__">All folders <span class="count">${files.length}</span></button>`;
      pathFilters.appendChild(allBtn);

      for (const [folder, count] of entries) {
        const li = document.createElement('li');
        const isRoot = folder === '__root__';
        const pathKey = isRoot ? '' : folder;
        const depth = isRoot ? 0 : folder.split('/').length;
        const label = isRoot ? '(root)' : folder.split('/').pop();
        const isActive = activePathPrefix === pathKey;
        li.innerHTML = `<button class="${isActive ? 'active' : ''}" data-path="${pathKey}" data-depth="${depth}" title="${isRoot ? 'Library root' : folder}"><span class="path-label">${label}</span><span class="count">${count}</span></button>`;
        pathFilters.appendChild(li);
      }

      pathFilters.querySelectorAll('button').forEach((btn) => {
        btn.onclick = () => {
          pathFilters.querySelector('.active')?.classList.remove('active');
          btn.classList.add('active');
          const key = btn.dataset.path;
          activePathPrefix = key === '__all__' ? null : key;
          updateFolderNav();
          renderGrid();
        };
      });
    }

    function getFilteredFiles() {
      const dupeMembers = activeCategory === 'duplicates'
        ? buildDuplicateIndex().memberIds
        : null;
      return sortFileList(files.filter((f) => {
        const meta = getMeta(f.id);
        if (searchQuery && !f.nameLower.includes(searchQuery) && !f.pathLower.includes(searchQuery)) return false;
        if (activeCategory === 'duplicates') {
          if (!dupeMembers.has(f.id)) return false;
          if (activeTag && !meta.tags.includes(activeTag)) return false;
          return true;
        }
        if (!fileMatchesPathPrefix(f)) return false;
        if (activeCategory === 'inbox' && !isInboxItem(f.id)) return false;
        if (activeCategory === 'todo' && !isTodoItem(f.id)) return false;
        if (activeCategory === 'spare' && !isSpareItem(f.id)) return false;
        if (activeCategory === 'printed-month' && !printedInPreviousCalendarMonth(meta)) return false;
        if (activeCategory === 'uncategorized' && meta.category) return false;
        if (activeCategory !== 'all' && activeCategory !== 'uncategorized' && activeCategory !== 'inbox' && activeCategory !== 'todo' && activeCategory !== 'spare' && activeCategory !== 'printed-month' && meta.category !== activeCategory) return false;
        if (activeTag && !meta.tags.includes(activeTag)) return false;
        return true;
      }));
    }

    function updateCounts() {
      const inboxCount = files.filter((f) => isInboxItem(f.id)).length;
      const todoCount = files.filter((f) => isTodoItem(f.id)).length;
      const spareCount = files.filter((f) => isSpareItem(f.id)).length;
      const dupeCount = buildDuplicateIndex().memberIds.size;
      $('countInbox').textContent = inboxCount;
      $('countTodo').textContent = todoCount;
      $('countSpare').textContent = spareCount;
      $('countAll').textContent = files.length;
      $('countUncat').textContent = files.filter((f) => !getMeta(f.id).category).length;
      $('countPrinted').textContent = files.filter((f) => getMeta(f.id).category === 'printed').length;
      const countPrintedMonth = $('countPrintedMonth');
      if (countPrintedMonth) {
        countPrintedMonth.textContent = files.filter((f) => printedInPreviousCalendarMonth(getMeta(f.id))).length;
      }
      $('countWip').textContent = files.filter((f) => getMeta(f.id).category === 'wip').length;
      const countArchive = $('countArchive');
      if (countArchive) countArchive.textContent = files.filter((f) => getMeta(f.id).category === 'archive').length;
      $('countFav').textContent = files.filter((f) => getMeta(f.id).category === 'favorite').length;
      const countDupes = $('countDupes');
      if (countDupes) countDupes.textContent = dupeCount;
      updateStartNextPrintBtn(todoCount);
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
      const canChooseSlicer = isTauri && !!rootPath;
      btn.disabled = !canStart;
      if (chevron) chevron.disabled = !canChooseSlicer;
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
        chevron.title = canChooseSlicer ? 'Choose slicer' : btn.title;
      }
    }

    function getNextPrintFile() {
      const queue = files.filter((f) => isTodoItem(f.id));
      if (!queue.length) return null;
      // Newest first (highest createdMs), then name for stability
      return [...queue].sort((a, b) => {
        const dt = (b.createdMs || 0) - (a.createdMs || 0);
        return dt || a.name.localeCompare(b.name);
      })[0];
    }

    async function revealFileInLibrary(fileId) {
      const file = files.find((f) => f.id === fileId);
      if (!file) return;

      activeCategory = 'todo';
      activeTag = null;
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      document.querySelectorAll('.view-filter').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.category === 'todo');
      });
      renderTagFilters();
      adoptSortPrefsForCurrentView();

      const folder = getFileFolder(file);
      activePathPrefix = folder || null;
      if (folder === '') activePathPrefix = null;
      renderPathFilters();
      updateFolderNav();
      renderGrid();

      // If not visible at overview (nested), open its folder
      if (folder && !getFilteredFiles().some((f) => f.id === fileId)) {
        openFolderView(folder);
      }

      setSelection([fileId]);
      requestAnimationFrame(() => {
        const card = cardElements.get(fileId);
        card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        flashImportedCards([fileId]);
      });
    }

    async function startNextPrint(slicer = getNextPrintSlicer()) {
      if (!isTauri || !rootPath) {
        await dialogAlert({
          title: 'Start next print',
          message: 'Start next print is available in the desktop app with a library folder selected.',
        });
        return;
      }
      const next = getNextPrintFile();
      if (!next) {
        await dialogAlert({
          title: 'Start next print',
          message: 'Nothing in To print. Add a model to the print queue first.',
        });
        return;
      }
      const chosen = normalizeNextPrintSlicer(slicer);
      await revealFileInLibrary(next.id);
      if (chosen === 'prusa') await openInPrusaSlicer(next.id);
      else await openInBambuStudio(next.id);
    }

    function renderTagChip(tag, active) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip' + (active ? ' active' : '') + (tag === PRINT_TAGS.todo ? ' todo-tag' : '') + (tag === PRINT_TAGS.spare ? ' spare-tag' : '');
      chip.textContent = tag;
      chip.dataset.drop = `tag:${tag}`;
      chip.onclick = () => {
        activeTag = activeTag === tag ? null : tag;
        resetFolderFilter();
        adoptSortPrefsForCurrentView();
        renderTagFilters();
        renderGrid();
      };
      return chip;
    }

    function renderTagFilters() {
      tagFilters.innerHTML = '';
      [...allTags].sort().forEach((tag) => {
        tagFilters.appendChild(renderTagChip(tag, activeTag === tag));
      });
    }

    function tagSpanHtml(tag) {
      const cls = tag === PRINT_TAGS.todo ? 'todo-tag' : tag === PRINT_TAGS.spare ? 'spare-tag' : '';
      return cls ? `<span class="${cls}">${tag}</span>` : `<span>${tag}</span>`;
    }

    function applySelectionClasses() {
      grid.querySelectorAll('.card[data-id]').forEach((card) => {
        card.classList.toggle('selected', selectedIds.has(card.dataset.id));
      });
      grid.querySelectorAll('.card.folder-card').forEach((card) => {
        const ids = idsForMarqueeCard(card);
        card.classList.toggle(
          'selected',
          ids.length > 0 && ids.every((id) => selectedIds.has(id)),
        );
      });
      updateSelectionBar();
    }

    function updateSelectionBar() {
      const count = selectedIds.size;
      const bar = $('selectionBar');
      const openBtn = $('openSelectedBtn');
      bar.hidden = count === 0;
      $('selectionCount').textContent = `${count} selected`;
      openBtn.hidden = count !== 1;
    }

    function clearSelection() {
      selectedIds.clear();
      selectionAnchor = null;
      applySelectionClasses();
    }

    function setSelection(ids, { replace = true } = {}) {
      if (replace) selectedIds.clear();
      for (const id of ids) selectedIds.add(id);
      if (ids.length) selectionAnchor = ids[ids.length - 1];
      applySelectionClasses();
    }

    function toggleSelected(id) {
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      selectionAnchor = id;
      applySelectionClasses();
    }

    function selectRange(fromId, toId) {
      const filtered = getFilteredFiles();
      const fromIdx = filtered.findIndex((f) => f.id === fromId);
      const toIdx = filtered.findIndex((f) => f.id === toId);
      if (fromIdx === -1 || toIdx === -1) {
        setSelection([toId]);
        return;
      }
      const start = Math.min(fromIdx, toIdx);
      const end = Math.max(fromIdx, toIdx);
      setSelection(filtered.slice(start, end + 1).map((f) => f.id));
    }

    function handleCardSelect(id, e) {
      if (marqueeActive) return;
      // Mouse selection takes over from keyboard triage.
      clearTriageFocus();
      if (e.shiftKey && selectionAnchor) {
        selectRange(selectionAnchor, id);
      } else if (e.metaKey || e.ctrlKey) {
        toggleSelected(id);
      } else {
        setSelection([id]);
      }
    }

    function rectsIntersect(a, b) {
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    }

    function idsForMarqueeCard(card) {
      if (card.dataset.id) return [card.dataset.id];
      if (card.dataset.folder != null) {
        const key = card.dataset.folder;
        return files
          .filter((f) => {
            const dir = getFileFolder(f);
            return dir === key || dir.startsWith(`${key}/`);
          })
          .map((f) => f.id);
      }
      return [];
    }

    function initMarqueeSelect() {
      const mainEl = document.querySelector('main');
      if (!mainEl) return;

      let marqueeEl = null;
      let start = null;
      let additive = false;

      const canStartMarquee = (target) => {
        if (!target) return false;
        if (target.closest('.card, button, input, select, textarea, a, label, .selection-bar, .toolbar-filters, .toolbar-search, .sort-control, .view-toggle, .modal-backdrop, .context-menu')) {
          return false;
        }
        // Empty space in the grid or main padding — not the toolbar controls.
        return !!(target.closest('main'));
      };

      const collectHits = (rect) => {
        const hits = [];
        const seen = new Set();
        grid.querySelectorAll('.card[data-id], .card.folder-card').forEach((card) => {
          if (!rectsIntersect(card.getBoundingClientRect(), rect)) return;
          for (const id of idsForMarqueeCard(card)) {
            if (seen.has(id)) continue;
            seen.add(id);
            hits.push(id);
          }
        });
        return hits;
      };

      const previewHits = (rect) => {
        const hitSet = new Set(collectHits(rect));
        grid.querySelectorAll('.card[data-id]').forEach((card) => {
          const id = card.dataset.id;
          const selected = additive
            ? (selectedIds.has(id) || hitSet.has(id))
            : hitSet.has(id);
          card.classList.toggle('selected', selected);
        });
        grid.querySelectorAll('.card.folder-card').forEach((card) => {
          const ids = idsForMarqueeCard(card);
          const selected = ids.length > 0 && ids.every((id) => (
            additive ? (selectedIds.has(id) || hitSet.has(id)) : hitSet.has(id)
          ));
          card.classList.toggle('selected', selected);
        });
      };

      mainEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (!canStartMarquee(e.target)) return;
        if (e.metaKey || e.ctrlKey) return;

        marqueeActive = true;
        additive = e.shiftKey;
        start = { x: e.clientX, y: e.clientY };
        const originRect = mainEl.getBoundingClientRect();

        marqueeEl = document.createElement('div');
        marqueeEl.className = 'selection-marquee';
        mainEl.appendChild(marqueeEl);

        if (!additive) {
          selectedIds.clear();
          applySelectionClasses();
        }

        const update = (clientX, clientY) => {
          const x1 = Math.min(start.x, clientX) - originRect.left + mainEl.scrollLeft;
          const y1 = Math.min(start.y, clientY) - originRect.top + mainEl.scrollTop;
          const x2 = Math.max(start.x, clientX) - originRect.left + mainEl.scrollLeft;
          const y2 = Math.max(start.y, clientY) - originRect.top + mainEl.scrollTop;
          marqueeEl.style.left = `${x1}px`;
          marqueeEl.style.top = `${y1}px`;
          marqueeEl.style.width = `${Math.max(0, x2 - x1)}px`;
          marqueeEl.style.height = `${Math.max(0, y2 - y1)}px`;

          previewHits({
            left: Math.min(start.x, clientX),
            top: Math.min(start.y, clientY),
            right: Math.max(start.x, clientX),
            bottom: Math.max(start.y, clientY),
          });
        };

        const finish = (ev) => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          marqueeEl?.remove();
          marqueeEl = null;

          const dx = Math.abs(ev.clientX - start.x);
          const dy = Math.abs(ev.clientY - start.y);
          if (dx < 4 && dy < 4) {
            if (!additive) clearSelection();
            marqueeActive = false;
            return;
          }

          const hits = collectHits({
            left: Math.min(start.x, ev.clientX),
            top: Math.min(start.y, ev.clientY),
            right: Math.max(start.x, ev.clientX),
            bottom: Math.max(start.y, ev.clientY),
          });

          if (additive) {
            for (const id of hits) selectedIds.add(id);
            if (hits.length) selectionAnchor = hits[hits.length - 1];
          } else {
            selectedIds.clear();
            for (const id of hits) selectedIds.add(id);
            selectionAnchor = hits.length ? hits[hits.length - 1] : null;
          }

          marqueeActive = false;
          if (hits.length) clearTriageFocus();
          applySelectionClasses();
        };

        const onMove = (ev) => {
          ev.preventDefault();
          update(ev.clientX, ev.clientY);
        };
        const onUp = (ev) => finish(ev);

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        e.preventDefault();
        update(e.clientX, e.clientY);
      });
    }

    function updateGridStats(filtered) {
      const inboxCount = files.filter((f) => isInboxItem(f.id)).length;
      const todoCount = files.filter((f) => isTodoItem(f.id)).length;
      const spareCount = files.filter((f) => isSpareItem(f.id)).length;

      if (activeCategory === 'inbox') {
        stats.textContent = filtered.length === files.length
          ? `${files.length} model${files.length !== 1 ? 's' : ''}`
          : `${filtered.length} of ${files.length}`;
      } else if (activeCategory === 'todo') {
        stats.textContent = todoCount === 0
          ? 'Print queue empty'
          : `${filtered.length} to print`;
      } else       if (activeCategory === 'spare') {
        stats.textContent = spareCount === 0
          ? 'No spare prints saved'
          : `${filtered.length} spare print${filtered.length !== 1 ? 's' : ''}`;
      } else if (activeCategory === 'printed-month') {
        stats.textContent = filtered.length === 0
          ? 'Nothing printed last month'
          : `${filtered.length} printed last month`;
      } else if (activeCategory === 'duplicates') {
        const n = buildDuplicateIndex().memberIds.size;
        stats.textContent = n === 0
          ? 'No duplicates found'
          : `${filtered.length} duplicate${filtered.length !== 1 ? 's' : ''}`;
      } else {
        stats.textContent = filtered.length === files.length
          ? `${files.length} model${files.length !== 1 ? 's' : ''}`
          : `${filtered.length} of ${files.length}`;
      }
    }

    function buildCard(f, { grouped = false } = {}) {
      const meta = getMeta(f.id);
      const inInbox = isInboxItem(f.id);
      const onTodo = isTodoItem(f.id);
      const onSpare = isSpareItem(f.id);
      const dupeKind = activeCategory === 'duplicates' ? getDuplicateKind(f.id) : null;
      const card = document.createElement('article');
      card.className = 'card'
        + (selectedIds.has(f.id) ? ' selected' : '')
        + (inInbox ? ' inbox-item' : '')
        + (onTodo && activeCategory === 'todo' ? ' print-todo-item' : '')
        + (onSpare && activeCategory === 'spare' ? ' print-spare-item' : '')
        + (dupeKind === 'exact' ? ' dupe-exact' : '')
        + (dupeKind === 'possible' ? ' dupe-possible' : '')
        + (activeCategory === 'inbox' && f.id === triageFocusId ? ' triage-focus' : '');
      card.dataset.id = f.id;

      let cardActions = '';
      if (activeCategory === 'todo' && onTodo) {
        cardActions = `<div class="card-actions"><button class="done-btn" data-action="done">Mark printed ✓</button></div>`;
      } else if (activeCategory === 'spare' && onSpare) {
        cardActions = `<div class="card-actions"><button data-action="queue">Print again</button><button data-action="remove-spare">Remove</button></div>`;
      }

      const metaLine = cardMetaLine(f, { grouped });
      const printLine = formatPrintHistory(meta);

      const dupeBadge = dupeKind === 'exact'
        ? '<span class="dupe-badge exact">Exact</span>'
        : dupeKind === 'possible'
          ? '<span class="dupe-badge possible">Possible</span>'
          : '';

      card.innerHTML = `
        <div class="card-preview">
          ${inInbox && activeCategory !== 'inbox' ? '<span class="inbox-badge">Inbox</span>' : ''}
          ${dupeBadge}
          <canvas width="${THUMB_SIZE}" height="${THUMB_SIZE}"></canvas>
          <div class="loading" hidden>Rendering…</div>
        </div>
        <div class="card-body">
          <div class="card-name" title="${f.path}">${f.name}</div>
          <div class="card-meta">${metaLine}${printLine ? `<div class="card-print-history${metaLine ? ' has-prefix' : ''}">${printLine}</div>` : ''}</div>
          ${cardDateHtml(f)}
          <div class="card-tags">${meta.tags.map((t) => tagSpanHtml(t)).join('')}</div>
          ${cardActions}
        </div>`;

      card.querySelectorAll('.card-actions button').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const action = btn.dataset.action;
          if (action === 'done') {
            markPrinted(f.id);
            renderGrid();
          } else if (action === 'queue') {
            togglePrintTag(f.id, PRINT_TAGS.todo);
            renderGrid();
          } else if (action === 'remove-spare') {
            togglePrintTag(f.id, PRINT_TAGS.spare);
            renderGrid();
          }
        };
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('.card-actions button')) return;
        handleCardSelect(f.id, e);
      });
      card.addEventListener('dblclick', (e) => {
        if (e.target.closest('.card-actions button')) return;
        e.preventDefault();
        openModal(f.id);
      });
      card.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.card-actions button')) return;
        e.preventDefault();
        e.stopPropagation();
        if (!selectedIds.has(f.id)) setSelection([f.id]);
        showModelContextMenu(e.clientX, e.clientY, [...selectedIds]);
      });
      attachCardDrag(card, f.id);
      return card;
    }

    function applyTextFilter() {
      const filtered = getFilteredFiles();
      updateGridStats(filtered);

      if (filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        if (searchQuery) {
          emptyState.innerHTML = `
            <h2>No matches</h2>
            <p>No filenames or paths match your search.</p>`;
        }
        return;
      }

      grid.hidden = false;
      emptyState.hidden = true;

      const visibleIds = new Set(filtered.map((f) => f.id));
      for (const [id, card] of cardElements) {
        if (!visibleIds.has(id)) {
          card.remove();
        }
      }

      if (activeCategory === 'duplicates') {
        renderDuplicatesGrid(filtered, { resetThumbs: false });
      } else {
        renderGroupedGrid(filtered, { reuseCards: true });
      }
      if (activeCategory === 'inbox') applyTriageFocusClass();
    }

    function scheduleTextFilter() {
      clearTimeout(textFilterTimer);
      textFilterTimer = setTimeout(() => {
        requestAnimationFrame(() => {
          if (getLayoutKey() === gridLayoutKey && cardElements.size > 0) {
            applyTextFilter();
          } else {
            renderGrid();
          }
        });
      }, TEXT_FILTER_DELAY);
    }

    function renderGrid() {
      if (files.length === 0) {
        emptyState.innerHTML = INITIAL_EMPTY_HTML;
        $('pickFolderBtn2').onclick = pickFolder;
        emptyState.hidden = false;
        grid.hidden = true;
        return;
      }

      const filtered = getFilteredFiles();
      updateGridStats(filtered);

      grid.innerHTML = '';
      cardElements.clear();
      gridLayoutKey = getLayoutKey();
      if (activeCategory === 'inbox' && filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        emptyState.innerHTML = `
          <h2>Inbox empty</h2>
          <p>Every model has a category or at least one tag. Nice work.</p>
          <button class="primary view-filter" data-category="all">Browse all models</button>`;
        emptyState.querySelector('button').onclick = () => setViewFilter('all');
        return;
      }

      if (activeCategory === 'todo' && filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        emptyState.innerHTML = `
          <h2>Print queue empty</h2>
          <p>Add models with the <strong>todo</strong> tag from any model detail view.</p>
          <button class="primary view-filter" data-category="all">Browse all models</button>`;
        emptyState.querySelector('button').onclick = () => setViewFilter('all');
        return;
      }

      if (activeCategory === 'spare' && filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        emptyState.innerHTML = `
          <h2>No spare prints yet</h2>
          <p>Tag handy reprints with <strong>spare</strong> so you can find them when the printer is free.</p>
          <button class="primary view-filter" data-category="all">Browse all models</button>`;
        emptyState.querySelector('button').onclick = () => setViewFilter('all');
        return;
      }

      if (activeCategory === 'printed-month' && filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        emptyState.innerHTML = `
          <h2>Nothing printed last month</h2>
          <p>No models have a print logged in the previous calendar month.</p>
          <button class="primary view-filter" data-category="all">Browse all models</button>`;
        emptyState.querySelector('button').onclick = () => setViewFilter('all');
        return;
      }

      if (activeCategory === 'duplicates' && filtered.length === 0 && files.length > 0) {
        grid.hidden = true;
        emptyState.hidden = false;
        emptyState.innerHTML = `
          <h2>No duplicates found</h2>
          <p>No exact content matches or same-name copies in different folders.</p>
          <button class="primary view-filter" data-category="all">Browse all models</button>`;
        emptyState.querySelector('button').onclick = () => setViewFilter('all');
        return;
      }

      grid.hidden = false;
      emptyState.hidden = true;

      // Soft thumb refresh on view switches — avoid reloading every model.
      if (activeCategory === 'duplicates') {
        renderDuplicatesGrid(filtered, { resetThumbs: false });
      } else {
        renderGroupedGrid(filtered, { resetThumbs: false });
      }
      updateFolderNav();
      if (activeCategory === 'inbox') applyTriageFocusClass();
    }

    function canModifyFiles() {
      return isTauri && !!rootPath;
    }

    function getMoveFolderOptions() {
      const folders = new Set(['']);
      for (const f of files) {
        const dir = getDirname(f.path);
        if (dir) folders.add(dir);
      }
      return [...folders].sort((a, b) => {
        if (a === '') return -1;
        if (b === '') return 1;
        return a.localeCompare(b);
      });
    }

    async function migrateFileRecord(oldId, newId) {
      if (metadata[oldId]) {
        metadata[newId] = metadata[oldId];
        delete metadata[oldId];
      }
      const thumb = await dbGet('thumbnails', thumbCacheKey(oldId))
        || await dbGet('thumbnails', oldId);
      if (thumb) {
        await dbSet('thumbnails', thumbCacheKey(newId), thumb);
        // Keep legacy key migration path for both themes when possible
        for (const theme of ['dark', 'light']) {
          const keyed = await dbGet('thumbnails', `${theme}:3:${oldId}`);
          if (keyed) {
            await dbSet('thumbnails', `${theme}:3:${newId}`, keyed);
            await dbDelete('thumbnails', `${theme}:3:${oldId}`);
          }
        }
        await dbDelete('thumbnails', oldId);
      }
      const hashEntry = await dbGet('hashes', oldId);
      if (hashEntry) {
        await dbSet('hashes', newId, hashEntry);
        await dbDelete('hashes', oldId);
      }
      if (hashById.has(oldId)) {
        hashById.set(newId, hashById.get(oldId));
        hashById.delete(oldId);
      }
      invalidateDuplicateIndex();
    }

    function applyCategoryToFiles(ids, category) {
      for (const id of ids) {
        metadata[id] = { ...getMeta(id), category };
      }
      saveMeta();
      updateCounts();
      renderGrid();
    }

    function applyTagToFiles(ids, tag) {
      if (!tag) return;
      allTags.add(tag);
      for (const id of ids) {
        const meta = getMeta(id);
        if (!meta.tags.includes(tag)) {
          metadata[id] = { ...meta, tags: [...meta.tags, tag] };
        }
      }
      saveMeta();
      updateCounts();
      renderTagFilters();
      renderGrid();
    }

    function getDragIds(cardId) {
      if (selectedIds.has(cardId) && selectedIds.size > 1) {
        return [...selectedIds];
      }
      return [cardId];
    }

    function applyDrop(dropAction, ids) {
      if (dropAction == null || dropAction === undefined || !ids.length) return;

      if (dropAction === 'inbox') {
        for (const id of ids) {
          metadata[id] = { ...getMeta(id), category: '', tags: [] };
        }
      } else if (dropAction === 'todo') {
        for (const id of ids) {
          const meta = getMeta(id);
          if (!meta.tags.includes(PRINT_TAGS.todo)) {
            metadata[id] = { ...meta, tags: [...meta.tags, PRINT_TAGS.todo] };
          }
        }
      } else if (dropAction === 'spare') {
        for (const id of ids) {
          const meta = getMeta(id);
          if (!meta.tags.includes(PRINT_TAGS.spare)) {
            metadata[id] = { ...meta, tags: [...meta.tags, PRINT_TAGS.spare] };
          }
        }
      } else if (dropAction === 'favorite') {
        for (const id of ids) {
          metadata[id] = { ...getMeta(id), category: 'favorite' };
        }
      } else if (dropAction.startsWith('category:')) {
        const category = dropAction.slice('category:'.length);
        if (category === 'printed') {
          for (const id of ids) {
            const meta = getMeta(id);
            metadata[id] = {
              ...meta,
              category: 'printed',
              tags: meta.tags.filter((t) => t !== PRINT_TAGS.todo),
            };
          }
        } else {
          for (const id of ids) {
            metadata[id] = { ...getMeta(id), category };
          }
        }
      } else if (dropAction.startsWith('tag:')) {
        applyTagToFiles(ids, dropAction.slice('tag:'.length));
        return;
      }

      saveMeta();
      updateCounts();
      renderTagFilters();
      renderGrid();
    }

    // Tiny fallback if ghost snapshot fails — plugin requires a real PNG data URL / path.
    const OS_DRAG_ICON_FALLBACK =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const OS_DRAG_EDGE_PX = 8;

    function pointerNearOrOutsideWindow(x, y) {
      return (
        x < OS_DRAG_EDGE_PX ||
        y < OS_DRAG_EDGE_PX ||
        x > window.innerWidth - OS_DRAG_EDGE_PX ||
        y > window.innerHeight - OS_DRAG_EDGE_PX
      );
    }

    function initDragDrop() {
      let hoverTarget = null;
      let pointerDrag = null;
      let dragGhost = null;
      let osDragStarted = false;
      let osHandoffInFlight = false;
      const DRAG_THRESHOLD = 6;

      function clearTextSelection() {
        const sel = window.getSelection?.();
        if (sel && sel.rangeCount) sel.removeAllRanges();
      }

      function onSelectStart(e) {
        e.preventDefault();
      }

      function clearDropHover() {
        hoverTarget?.classList.remove('drop-target-hover');
        hoverTarget = null;
      }

      function removeDragGhost() {
        dragGhost?.remove();
        dragGhost = null;
      }

      function canvasToImgHtml(canvas) {
        if (!canvas) return '';
        try {
          const url = canvas.toDataURL('image/png');
          return `<img src="${url}" alt="" draggable="false" />`;
        } catch {
          return '';
        }
      }

      function createDragGhost(card, ids, x, y) {
        removeDragGhost();
        const ghost = document.createElement('div');
        ghost.className = 'drag-ghost';
        const name = card.querySelector('.card-name')?.textContent?.trim() || 'Item';
        const isFolder = card.classList.contains('folder-card');
        let canvases = [];
        if (!isFolder && ids.length > 1) {
          for (const id of ids) {
            const c = cardElements.get(id)?.querySelector('canvas');
            if (c) canvases.push(c);
            if (canvases.length >= 4) break;
          }
        } else {
          canvases = [...card.querySelectorAll('canvas')].slice(0, 4);
        }
        let previewInner = canvases.map(canvasToImgHtml).filter(Boolean).join('');
        if (!previewInner) {
          previewInner = `<div style="color:var(--muted);font-size:0.75rem">${isFolder ? 'Folder' : 'Model'}</div>`;
        }
        const countBadge = ids.length > 1
          ? `<span class="drag-ghost-count">${ids.length}</span>`
          : '';
        const meta = isFolder
          ? `${ids.length} model${ids.length !== 1 ? 's' : ''}`
          : (ids.length > 1 ? `${ids.length} selected` : 'Drop on a list or tag');
        const multiTile = canvases.length > 1;

        ghost.innerHTML = `
          ${countBadge}
          <div class="drag-ghost-preview${multiTile ? ' folder-preview' : ''}">${previewInner}</div>
          <div class="drag-ghost-body">
            <div class="drag-ghost-name">${name}</div>
            <div class="drag-ghost-meta">${meta}</div>
          </div>`;
        document.body.appendChild(ghost);
        dragGhost = ghost;
        moveDragGhost(x, y);
      }

      function moveDragGhost(x, y) {
        if (!dragGhost) return;
        dragGhost.style.left = `${x}px`;
        dragGhost.style.top = `${y}px`;
      }

      /** Snapshot the in-app drag ghost (tiles + count) as a PNG data URL for OS drag. */
      function captureDragGhostIcon() {
        if (!dragGhost) return null;
        try {
          const preview = dragGhost.querySelector('.drag-ghost-preview');
          const imgs = [...(preview?.querySelectorAll('img') || [])].filter(
            (img) => img.complete && img.naturalWidth > 0,
          );
          const countText = dragGhost.querySelector('.drag-ghost-count')?.textContent?.trim() || '';
          const size = 160;
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;

          const bg =
            getComputedStyle(preview || dragGhost).backgroundColor ||
            getComputedStyle(dragGhost).backgroundColor ||
            '#1a1a1e';
          ctx.fillStyle = bg;
          ctx.beginPath();
          const r = 10;
          ctx.moveTo(r, 0);
          ctx.arcTo(size, 0, size, size, r);
          ctx.arcTo(size, size, 0, size, r);
          ctx.arcTo(0, size, 0, 0, r);
          ctx.arcTo(0, 0, size, 0, r);
          ctx.closePath();
          ctx.fill();

          if (imgs.length > 1) {
            const gap = 2;
            const pad = 4;
            const cell = (size - pad * 2 - gap) / 2;
            imgs.slice(0, 4).forEach((img, i) => {
              const col = i % 2;
              const row = Math.floor(i / 2);
              const x = pad + col * (cell + gap);
              const y = pad + row * (cell + gap);
              ctx.save();
              ctx.beginPath();
              ctx.roundRect?.(x, y, cell, cell, 4);
              if (!ctx.roundRect) {
                ctx.rect(x, y, cell, cell);
              }
              ctx.clip();
              ctx.drawImage(img, x, y, cell, cell);
              ctx.restore();
            });
          } else if (imgs[0]) {
            ctx.drawImage(imgs[0], 0, 0, size, size);
          } else {
            ctx.fillStyle = getComputedStyle(dragGhost).getPropertyValue('color') || '#888';
            ctx.font = '12px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('Model', size / 2, size / 2);
          }

          if (countText) {
            const badgeR = 11;
            const bx = size - badgeR - 6;
            const by = badgeR + 6;
            ctx.fillStyle = getComputedStyle(document.documentElement)
              .getPropertyValue('--accent')
              .trim() || '#3b82f6';
            ctx.beginPath();
            ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 11px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(countText, bx, by);
          }

          return canvas.toDataURL('image/png');
        } catch (err) {
          console.warn('Could not snapshot drag ghost for OS icon', err);
          return null;
        }
      }

      function endDragUi() {
        document.body.classList.remove('drag-active', 'drag-pending', 'sidebar-drag-open');
        document.querySelectorAll('.card.dragging').forEach((el) => el.classList.remove('dragging'));
        clearDropHover();
        document.querySelectorAll('.drop-target-hover').forEach((el) => el.classList.remove('drop-target-hover'));
        removeDragGhost();
        clearTextSelection();
      }

      function dropTargetFromPoint(x, y) {
        const el = document.elementFromPoint(x, y);
        return el?.closest?.('[data-drop]') || null;
      }

      function updateHoverFromPoint(x, y) {
        const target = dropTargetFromPoint(x, y);
        if (hoverTarget === target) return;
        clearDropHover();
        hoverTarget = target;
        target?.classList.add('drop-target-hover');
      }

      function beginPointerDrag(drag, x, y) {
        currentDragIds = drag.ids;
        document.body.classList.add('drag-active');
        if (sidebarCollapsed) document.body.classList.add('sidebar-drag-open');
        clearTextSelection();
        drag.sourceCard?.classList.add('dragging');
        for (const id of drag.ids) {
          cardElements.get(id)?.classList.add('dragging');
        }
        if (drag.sourceCard) createDragGhost(drag.sourceCard, drag.ids, x, y);
        if (drag.allowOsDrag && isTauri) {
          prewarmOsDrag(drag);
          captureOsPointer(drag);
        }
      }

      function prewarmOsDrag(drag) {
        if (!rootPath || !drag.ids?.length) return;
        if (!drag.osDragModulePromise) {
          drag.osDragModulePromise = import('@crabnebula/tauri-plugin-drag').catch((err) => {
            drag.osDragModulePromise = null;
            throw err;
          });
        }
        if (!drag.osDragPathsPromise) {
          drag.osDragPathsPromise = invoke('absolute_paths_for_drag', {
            root: rootPath,
            relativePaths: drag.ids,
          });
        }
      }

      function captureOsPointer(drag) {
        if (!drag.sourceCard || drag.pointerId == null || drag.pointerCaptured) return;
        try {
          drag.sourceCard.setPointerCapture(drag.pointerId);
          drag.pointerCaptured = true;
        } catch {
          /* capture unsupported / already released */
        }
      }

      function releaseOsPointer(drag) {
        if (!drag?.pointerCaptured || !drag.sourceCard || drag.pointerId == null) return;
        try {
          if (drag.sourceCard.hasPointerCapture?.(drag.pointerId)) {
            drag.sourceCard.releasePointerCapture(drag.pointerId);
          }
        } catch {
          /* ignore */
        }
        drag.pointerCaptured = false;
      }

      async function prepareOsFileDrag(drag) {
        if (!isTauri || !rootPath || !drag?.ids?.length) return null;
        prewarmOsDrag(drag);
        const [mod, absolutePaths] = await Promise.all([
          drag.osDragModulePromise,
          drag.osDragPathsPromise,
        ]);
        if (!absolutePaths?.length || !mod?.startDrag) return null;
        return { startDrag: mod.startDrag, absolutePaths };
      }

      function finishPointerDrag(x, y) {
        if (osDragStarted) {
          currentDragIds = null;
          endDragUi();
          return false;
        }
        const ids = currentDragIds;
        const target = dropTargetFromPoint(x, y);
        const action = target?.dataset?.drop;
        currentDragIds = null;
        endDragUi();
        if (ids?.length && action != null && action !== undefined) {
          applyDrop(action, ids);
          return true;
        }
        return false;
      }

      function clearPointerDragListeners() {
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('pointerup', onPointerUp, true);
        window.removeEventListener('pointercancel', onPointerUp, true);
        window.removeEventListener('selectstart', onSelectStart, true);
      }

      async function handOffToOsDrag(drag) {
        if (!drag || osHandoffInFlight || osDragStarted || drag.osDragBlocked) return;
        osHandoffInFlight = true;
        let prepared = null;
        try {
          prepared = await prepareOsFileDrag(drag);
        } catch (err) {
          console.warn('OS drag unavailable; keeping in-app drag', err);
          drag.osDragBlocked = true;
          osHandoffInFlight = false;
          return;
        }
        // User may have released while we prepared — don't start OS drag on a finished gesture.
        if (pointerDrag !== drag || osDragStarted) {
          osHandoffInFlight = false;
          return;
        }
        if (!prepared) {
          console.warn('OS drag unavailable; keeping in-app drag');
          drag.osDragBlocked = true;
          osHandoffInFlight = false;
          return;
        }

        // Snapshot tiles before tearing down the in-app ghost.
        const icon = captureDragGhostIcon() || OS_DRAG_ICON_FALLBACK;

        // Commit: native drag can proceed — abandon in-app drag.
        osDragStarted = true;
        releaseOsPointer(drag);
        if (pointerDrag === drag) pointerDrag = null;
        clearPointerDragListeners();
        currentDragIds = null;
        endDragUi();

        try {
          await prepared.startDrag({
            item: prepared.absolutePaths,
            icon,
          });
        } catch (err) {
          console.error('OS drag-out failed', err);
        } finally {
          osHandoffInFlight = false;
        }
      }

      function onPointerMove(e) {
        if (!pointerDrag || osDragStarted) return;
        const dx = e.clientX - pointerDrag.startX;
        const dy = e.clientY - pointerDrag.startY;
        if (!pointerDrag.active) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
          pointerDrag.active = true;
          beginPointerDrag(pointerDrag, e.clientX, e.clientY);
        }
        if (
          pointerDrag.active &&
          pointerDrag.allowOsDrag &&
          isTauri &&
          !pointerDrag.osDragBlocked &&
          !osHandoffInFlight &&
          pointerNearOrOutsideWindow(e.clientX, e.clientY)
        ) {
          void handOffToOsDrag(pointerDrag);
          return;
        }
        e.preventDefault();
        clearTextSelection();
        moveDragGhost(e.clientX, e.clientY);
        updateHoverFromPoint(e.clientX, e.clientY);
      }

      function onPointerUp(e) {
        if (!pointerDrag || osDragStarted) return;
        const drag = pointerDrag;
        pointerDrag = null;
        releaseOsPointer(drag);
        clearPointerDragListeners();

        if (drag.active) {
          const dropped = finishPointerDrag(e.clientX, e.clientY);
          if (dropped || drag.active) {
            // Suppress the click that follows a drag release.
            const suppress = (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              window.removeEventListener('click', suppress, true);
            };
            window.addEventListener('click', suppress, true);
            setTimeout(() => window.removeEventListener('click', suppress, true), 0);
          }
        } else {
          currentDragIds = null;
          endDragUi();
        }
      }

      function startPointerDrag(card, ids, e, { ignoreSelector, allowOsDrag = false } = {}) {
        if (e.button !== 0) return;
        if (ignoreSelector && e.target.closest(ignoreSelector)) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        if (!ids.length) return;

        osDragStarted = false;
        osHandoffInFlight = false;
        pointerDrag = {
          startX: e.clientX,
          startY: e.clientY,
          ids,
          sourceCard: card,
          active: false,
          allowOsDrag,
          pointerId: e.pointerId,
          pointerCaptured: false,
          osDragBlocked: false,
          osDragModulePromise: null,
          osDragPathsPromise: null,
        };
        document.body.classList.add('drag-pending');
        clearTextSelection();
        window.addEventListener('selectstart', onSelectStart, true);
        window.addEventListener('pointermove', onPointerMove, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('pointercancel', onPointerUp, true);
      }

      return {
        endDragUi,
        startCardPointerDrag(card, fileId, e) {
          startPointerDrag(card, getDragIds(fileId), e, {
            ignoreSelector: '.card-actions button',
            allowOsDrag: true,
          });
        },
        startFolderPointerDrag(card, fileIds, e) {
          startPointerDrag(card, fileIds, e, {
            ignoreSelector: '.folder-card-tag-row, .folder-card-tags, input, button',
            allowOsDrag: false,
          });
        },
      };
    }

    let dragController = {
      endDragUi: () => {},
      startCardPointerDrag: () => {},
      startFolderPointerDrag: () => {},
    };

    function attachCardDrag(card, fileId) {
      card.classList.add('card-draggable');
      card.draggable = false;
      card.addEventListener('pointerdown', (e) => {
        dragController.startCardPointerDrag(card, fileId, e);
      });
    }

    function attachFolderDrag(card, fileIds) {
      card.classList.add('card-draggable');
      card.draggable = false;
      card.addEventListener('pointerdown', (e) => {
        dragController.startFolderPointerDrag(card, fileIds, e);
      });
    }

    async function deleteFiles(ids) {
      if (!canModifyFiles()) {
        await dialogAlert({
          title: 'Delete unavailable',
          message: 'Delete is available in the desktop app with a folder selected.',
        });
        return;
      }
      const label = ids.length === 1
        ? files.find((f) => f.id === ids[0])?.name || 'this model'
        : `${ids.length} models`;
      const confirmed = await dialogConfirm({
        title: 'Delete model',
        message: `Delete ${label}? It moves to the trash, so you can undo it right after.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!confirmed) return;

      // One batch id groups this deletion so a single Undo restores all of it.
      const batchId = String(Date.now());
      const trashed = [];
      const errors = [];
      for (const id of ids) {
        try {
          const trashId = await invoke('trash_stl_file', {
            root: rootPath,
            relativePath: id,
            batchId,
          });
          trashed.push({ id, trashId, name: id.split('/').pop() });
          // Keep metadata, thumbnails, and hashes so Undo brings tags back.
          // They are purged only when the trash is emptied.
          hashById.delete(id);
          files = files.filter((f) => f.id !== id);
          selectedIds.delete(id);
          cardElements.delete(id);
          invalidateDuplicateIndex();
        } catch (err) {
          errors.push(`${id}: ${typeof err === 'string' ? err : err.message}`);
        }
      }

      await saveMeta();
      updateCounts();
      renderPathFilters();
      renderGrid();
      await refreshTrashStatus();

      if (trashed.length) {
        rememberTrashBatch(trashed);
        const message = trashed.length === 1
          ? `“${trashed[0].name}” moved to trash`
          : `${trashed.length} models moved to trash`;
        showActionToast(message, {
          actionLabel: 'Undo',
          onAction: () => restoreTrashBatch(trashed),
          duration: 10000,
        });
      }
      if (errors.length) {
        await dialogAlert({
          title: 'Some files could not be deleted',
          message: errors.join('\n'),
        });
      }
    }

    // Last deletion, for Cmd/Ctrl+Z.
    let lastTrashBatch = null;

    function rememberTrashBatch(entries) {
      lastTrashBatch = entries;
    }

    async function restoreTrashBatch(entries) {
      const restored = [];
      const errors = [];
      for (const entry of entries) {
        try {
          const relativePath = await invoke('restore_trashed_file', {
            root: rootPath,
            trashId: entry.trashId,
          });
          restored.push(relativePath);
        } catch (err) {
          errors.push(`${entry.name}: ${typeof err === 'string' ? err : err.message}`);
        }
      }

      if (restored.length) {
        lastTrashBatch = null;
        await refreshFileListFromDisk();
        setSelection(restored, { replace: true });
        renderGrid();
        showActionToast(
          restored.length === 1 ? `Restored “${restored[0].split('/').pop()}”` : `Restored ${restored.length} models`,
        );
        await refreshTrashStatus();
      }
      if (errors.length) {
        await dialogAlert({
          title: 'Could not restore',
          message: errors.join('\n'),
        });
      }
    }

    /**
     * Re-reads the library from disk and repaints, without resetting the
     * active view or sort. Used after restoring from the trash.
     */
    async function refreshFileListFromDisk() {
      if (!isTauri || !rootPath) return;
      files = (await invoke('scan_stl_folder', { root: rootPath })).map(normalizeFile);
      cardElements.clear();
      gridLayoutKey = '';
      await loadHashCacheForFiles(files);
      invalidateDuplicateIndex();
      updateCounts();
      renderPathFilters();
      renderGrid();
    }

    async function purgeFileCache(id) {
      delete metadata[id];
      await dbDelete('thumbnails', thumbCacheKey(id));
      await dbDelete('thumbnails', id);
      try { await dbDelete('thumbnails', `dark:${id}`); } catch { /* ignore */ }
      try { await dbDelete('thumbnails', `light:${id}`); } catch { /* ignore */ }
      try { await dbDelete('hashes', id); } catch { /* ignore */ }
      hashById.delete(id);
    }

    async function refreshTrashStatus() {
      const statusEl = $('trashStatus');
      const emptyBtn = $('emptyTrashBtn');
      if (!statusEl || !emptyBtn) return;
      if (!canModifyFiles()) {
        statusEl.textContent = 'Trash is available in the desktop app with a folder selected';
        emptyBtn.disabled = true;
        return;
      }
      try {
        const entries = await invoke('list_trashed_files', { root: rootPath });
        if (!entries.length) {
          statusEl.textContent = 'Trash is empty';
          emptyBtn.disabled = true;
          return;
        }
        const bytes = entries.reduce((sum, entry) => sum + (entry.size || 0), 0);
        statusEl.textContent = `${entries.length} ${entries.length === 1 ? 'model' : 'models'} · ${formatBytes(bytes)}`;
        emptyBtn.disabled = false;
      } catch {
        statusEl.textContent = 'Trash is empty';
        emptyBtn.disabled = true;
      }
    }

    async function emptyTrash() {
      if (!canModifyFiles()) return;
      let entries = [];
      try {
        entries = await invoke('list_trashed_files', { root: rootPath });
      } catch (err) {
        await dialogAlert({
          title: 'Empty trash failed',
          message: typeof err === 'string' ? err : err.message || String(err),
        });
        return;
      }
      if (!entries.length) {
        await refreshTrashStatus();
        return;
      }
      const confirmed = await dialogConfirm({
        title: 'Empty trash',
        message: `Permanently delete ${entries.length} ${entries.length === 1 ? 'model' : 'models'}? This cannot be undone.`,
        confirmLabel: 'Delete permanently',
        danger: true,
      });
      if (!confirmed) return;

      // Drop the cached metadata that Thumbnails/hashes/tags lived in.
      for (const entry of entries) {
        await purgeFileCache(entry.original_path);
      }
      try {
        await invoke('empty_trash', { root: rootPath });
        await saveMeta();
        invalidateDuplicateIndex();
        showActionToast('Trash emptied');
      } catch (err) {
        await dialogAlert({
          title: 'Empty trash failed',
          message: typeof err === 'string' ? err : err.message || String(err),
        });
      }
      lastTrashBatch = null;
      await refreshTrashStatus();
    }

    async function moveFiles(ids, destFolder) {
      if (!canModifyFiles()) {
        await dialogAlert({
          title: 'Move unavailable',
          message: 'Move is available in the desktop app with a folder selected.',
        });
        return;
      }

      const errors = [];
      for (const id of ids) {
        try {
          const newPath = await invoke('move_stl_file', {
            root: rootPath,
            relativePath: id,
            destFolder,
          });
          await migrateFileRecord(id, newPath);
          const file = files.find((f) => f.id === id);
          if (file) {
            file.id = newPath;
            file.path = newPath;
            file.name = newPath.split('/').pop();
            Object.assign(file, normalizeFile(file));
          }
          if (selectedIds.has(id)) {
            selectedIds.delete(id);
            selectedIds.add(newPath);
          }
          const card = cardElements.get(id);
          if (card) {
            cardElements.delete(id);
            cardElements.set(newPath, card);
            card.dataset.id = newPath;
          }
        } catch (err) {
          errors.push(`${id}: ${typeof err === 'string' ? err : err.message}`);
        }
      }

      await saveMeta();
      renderPathFilters();
      renderGrid();
      if (errors.length) {
        await dialogAlert({
          title: 'Some files could not be moved',
          message: errors.join('\n'),
        });
      }
    }

    async function renameFile(id) {
      if (!canModifyFiles()) {
        await dialogAlert({
          title: 'Rename unavailable',
          message: 'Rename is available in the desktop app with a folder selected.',
        });
        return;
      }
      const file = files.find((f) => f.id === id);
      if (!file) return;

      let inputValue = file.name;
      let error = '';
      for (;;) {
        const raw = await promptText({
          title: 'Rename model',
          label: 'New name',
          value: inputValue,
          error,
          confirmLabel: 'Rename',
        });
        if (raw === null) return;

        inputValue = raw.trim();
        if (!inputValue) {
          error = 'File name is required.';
          continue;
        }

        let newPath;
        try {
          newPath = await invoke('rename_stl_file', {
            root: rootPath,
            relativePath: id,
            newName: inputValue,
          });
        } catch (err) {
          error = typeof err === 'string' ? err : err.message || String(err);
          continue;
        }

        if (newPath === id) return;

        await migrateFileRecord(id, newPath);
        const next = files.find((f) => f.id === id);
        if (next) {
          next.id = newPath;
          next.path = newPath;
          next.name = newPath.split('/').pop();
          Object.assign(next, normalizeFile(next));
        }
        if (selectedIds.has(id)) {
          selectedIds.delete(id);
          selectedIds.add(newPath);
        }
        if (triageFocusId === id) triageFocusId = newPath;
        if (openFileId === id) {
          openFileId = newPath;
          if (modalTitle) modalTitle.textContent = newPath.split('/').pop();
        }
        const card = cardElements.get(id);
        if (card) {
          cardElements.delete(id);
          cardElements.set(newPath, card);
          card.dataset.id = newPath;
        }

        await saveMeta();
        renderPathFilters();
        renderGrid();
        return;
      }
    }

    function selectionSharesParent(ids) {
      if (!ids.length) return false;
      const parent = getDirname(ids[0]);
      return ids.every((id) => getDirname(id) === parent);
    }

    async function createFolderWithItems(ids) {
      if (!canModifyFiles()) {
        await dialogAlert({
          title: 'Create folder unavailable',
          message: 'Create folder is available in the desktop app with a folder selected.',
        });
        return;
      }
      if (!selectionSharesParent(ids)) {
        await dialogAlert({
          title: 'Create folder',
          message: 'Selected models must be in the same folder.',
        });
        return;
      }

      let inputValue = '';
      let error = '';
      let name = '';
      for (;;) {
        const raw = await promptText({
          title: 'Create folder with items',
          label: 'Folder name',
          value: inputValue,
          error,
          confirmLabel: 'Create',
        });
        if (raw === null) return;
        inputValue = raw.trim();
        if (!inputValue) {
          error = 'Folder name is required.';
          continue;
        }
        name = inputValue;
        break;
      }

      let result;
      try {
        result = await invoke('create_folder_with_items', {
          root: rootPath,
          relativePaths: ids,
          folderName: name,
        });
      } catch (err) {
        await dialogAlert({
          title: 'Create folder failed',
          message: typeof err === 'string' ? err : err.message || String(err),
        });
        return;
      }

      const errors = (result.errors || []).map((e) => `${e.path}: ${e.message}`);
      for (const item of result.moved || []) {
        const id = item.from;
        const newPath = item.to;
        await migrateFileRecord(id, newPath);
        const file = files.find((f) => f.id === id);
        if (file) {
          file.id = newPath;
          file.path = newPath;
          file.name = newPath.split('/').pop();
          Object.assign(file, normalizeFile(file));
        }
        if (selectedIds.has(id)) {
          selectedIds.delete(id);
          selectedIds.add(newPath);
        }
        const card = cardElements.get(id);
        if (card) {
          cardElements.delete(id);
          cardElements.set(newPath, card);
          card.dataset.id = newPath;
        }
      }

      await saveMeta();
      renderPathFilters();
      renderGrid();
      if (errors.length) {
        await dialogAlert({
          title: 'Some files could not be moved',
          message: errors.join('\n'),
        });
      }
    }

    async function promptMoveFolder() {
      const dest = await promptText({
        title: 'Move to folder',
        label: 'Relative path (leave empty for the library root)',
        value: '',
        confirmLabel: 'Move',
      });
      if (dest === null) return;
      return dest.trim().replace(/^\/+|\/+$/g, '').replace(/\\/g, '/');
    }

    async function promptTagName() {
      const raw = await promptText({
        title: 'Add tag',
        label: 'Tag name',
        value: '',
        confirmLabel: 'Add tag',
      });
      if (raw === null) return null;
      return raw.trim().toLowerCase();
    }

    function hideContextMenu() {
      contextMenu.hidden = true;
      $('startNextPrintChevron')?.setAttribute('aria-expanded', 'false');
    }

    function showContextMenuAt(x, y, items) {
      contextMenuList.innerHTML = '';
      for (const item of items) {
        if (item.type === 'separator') {
          const li = document.createElement('li');
          li.className = 'separator';
          contextMenuList.appendChild(li);
          continue;
        }
        if (item.type === 'label') {
          const li = document.createElement('li');
          li.className = 'menu-label';
          li.textContent = item.label;
          contextMenuList.appendChild(li);
          continue;
        }
        if (item.type === 'submenu') {
          const li = document.createElement('li');
          li.className = 'has-submenu';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = `${item.label} ▸`;
          li.appendChild(btn);
          const sub = document.createElement('ul');
          sub.className = 'context-submenu';
          for (const subItem of item.items) {
            const subLi = document.createElement('li');
            const subBtn = document.createElement('button');
            subBtn.type = 'button';
            subBtn.textContent = subItem.label;
            subBtn.disabled = !!subItem.disabled;
            subBtn.onclick = () => {
              hideContextMenu();
              subItem.action();
            };
            subLi.appendChild(subBtn);
            sub.appendChild(subLi);
          }
          li.appendChild(sub);
          contextMenuList.appendChild(li);
          continue;
        }
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = item.label;
        btn.disabled = !!item.disabled;
        if (item.danger) btn.className = 'danger';
        btn.onclick = () => {
          hideContextMenu();
          item.action();
        };
        li.appendChild(btn);
        contextMenuList.appendChild(li);
      }

      contextMenu.hidden = false;
      const pad = 8;
      const rect = contextMenu.getBoundingClientRect();
      let left = x;
      let top = y;
      if (left + rect.width > window.innerWidth - pad) left = window.innerWidth - rect.width - pad;
      if (top + rect.height > window.innerHeight - pad) top = window.innerHeight - rect.height - pad;
      contextMenu.style.left = `${Math.max(pad, left)}px`;
      contextMenu.style.top = `${Math.max(pad, top)}px`;

      contextMenu.querySelectorAll('.has-submenu').forEach((item) => {
        const sub = item.querySelector('.context-submenu');
        if (!sub) return;
        item.onmouseenter = () => {
          sub.classList.remove('submenu-left');
          const subRect = sub.getBoundingClientRect();
          if (subRect.right > window.innerWidth - pad) sub.classList.add('submenu-left');
        };
      });
    }

    function showModelContextMenu(x, y, ids) {
      const count = ids.length;
      const countLabel = count === 1 ? '1 model' : `${count} models`;
      const tagItems = [...allTags].sort().map((tag) => ({
        label: tag,
        action: () => applyTagToFiles(ids, tag),
      }));
      tagItems.push({
        label: 'Add new tag…',
        action: async () => {
          const tag = await promptTagName();
          if (tag) applyTagToFiles(ids, tag);
        },
      });

      const moveItems = getMoveFolderOptions().map((folder) => ({
        label: folder === '' ? '(root)' : folder,
        action: () => moveFiles(ids, folder),
        disabled: !canModifyFiles(),
      }));
      moveItems.push({
        label: 'New folder…',
        disabled: !canModifyFiles(),
        action: async () => {
          const dest = await promptMoveFolder();
          if (dest !== undefined) moveFiles(ids, dest);
        },
      });

      showContextMenuAt(x, y, [
        { type: 'label', label: countLabel },
        {
          label: 'Open',
          disabled: count !== 1,
          action: () => openModal(ids[0]),
        },
        {
          label: 'Open in Bambu Studio',
          disabled: !isTauri || !rootPath || count < 1,
          action: () => openInBambuStudio(ids),
        },
        {
          label: 'Open in PrusaSlicer',
          disabled: !isTauri || !rootPath || count < 1,
          action: () => openInPrusaSlicer(ids),
        },
        {
          label: 'Open in Finder',
          disabled: !isTauri || !rootPath || count !== 1,
          action: () => revealInFinder(ids[0]),
        },
        { type: 'separator' },
        {
          type: 'submenu',
          label: 'Assign category',
          items: CATEGORIES.map((cat) => ({
            label: cat.label,
            action: () => applyCategoryToFiles(ids, cat.value),
          })),
        },
        {
          type: 'submenu',
          label: 'Assign tag',
          items: tagItems.length > 1 ? tagItems : [{
            label: 'Add new tag…',
            action: async () => {
              const tag = await promptTagName();
              if (tag) applyTagToFiles(ids, tag);
            },
          }],
        },
        { type: 'separator' },
        {
          label: 'Create folder with items',
          disabled: !canModifyFiles() || !selectionSharesParent(ids),
          action: () => createFolderWithItems(ids),
        },
        {
          type: 'submenu',
          label: 'Move to',
          items: moveItems,
        },
        ...(count === 1
          ? [{
              label: 'Rename',
              disabled: !canModifyFiles(),
              action: () => renameFile(ids[0]),
            }]
          : []),
        {
          label: 'Delete',
          danger: true,
          disabled: !canModifyFiles(),
          action: () => deleteFiles(ids),
        },
      ]);
    }

    function showFolderContextMenu(x, y, folderKey, groupFiles) {
      const label = folderKey === '' ? '(root)' : folderKey.split('/').pop();
      const tagItems = [...allTags].sort().map((tag) => ({
        label: tag,
        action: () => addFolderTag(folderKey, groupFiles, tag),
      }));
      tagItems.push({
        label: 'Add new tag…',
        action: async () => {
          const tag = await promptTagName();
          if (tag) addFolderTag(folderKey, groupFiles, tag);
        },
      });

      showContextMenuAt(x, y, [
        { type: 'label', label: label },
        {
          label: 'Open folder',
          action: () => openFolderView(folderKey),
        },
        {
          label: 'Open in Finder',
          disabled: !isTauri || !rootPath,
          action: () => revealFolderInFinder(folderKey),
        },
        { type: 'separator' },
        {
          type: 'submenu',
          label: 'Assign category to all',
          items: CATEGORIES.map((cat) => ({
            label: cat.label,
            action: () => applyCategoryToFiles(groupFiles.map((f) => f.id), cat.value),
          })),
        },
        {
          type: 'submenu',
          label: 'Assign tag to all',
          items: tagItems.length > 1 ? tagItems : [{
            label: 'Add new tag…',
            action: async () => {
              const tag = await promptTagName();
              if (tag) addFolderTag(folderKey, groupFiles, tag);
            },
          }],
        },
      ]);
    }

    function initContextMenu() {
      document.addEventListener('click', hideContextMenu);
      document.addEventListener('contextmenu', (e) => {
        if (!contextMenu.contains(e.target)) hideContextMenu();
      });
      window.addEventListener('scroll', hideContextMenu, true);
      window.addEventListener('resize', hideContextMenu);
    }

    // ── Settings & folder watch ───────────────────────────────────────────
    function normalizeSidebarLayout(raw) {
      const next = structuredClone(DEFAULT_SIDEBAR_LAYOUT);
      if (!raw || typeof raw !== 'object') return next;

      if (Array.isArray(raw.sections)) {
        const seen = new Set();
        const ordered = [];
        for (const item of raw.sections) {
          if (!item?.id || !SIDEBAR_SECTION_LABELS[item.id] || seen.has(item.id)) continue;
          seen.add(item.id);
          ordered.push({ id: item.id, visible: item.visible !== false });
        }
        for (const item of next.sections) {
          if (!seen.has(item.id)) ordered.push(item);
        }
        next.sections = ordered;
      }

      if (Array.isArray(raw.lists)) {
        const seen = new Set();
        const ordered = [];
        for (const item of raw.lists) {
          if (!item?.id || !SIDEBAR_LIST_LABELS[item.id] || seen.has(item.id)) continue;
          seen.add(item.id);
          ordered.push({ id: item.id, visible: item.visible !== false });
        }
        for (const item of next.lists) {
          if (!seen.has(item.id)) ordered.push(item);
        }
        next.lists = ordered;
      }

      return next;
    }

    async function loadSidebarLayout() {
      const saved = await dbGet('meta', SIDEBAR_LAYOUT_KEY);
      sidebarLayout = normalizeSidebarLayout(saved);
    }

    async function saveSidebarLayout() {
      await dbSet('meta', SIDEBAR_LAYOUT_KEY, sidebarLayout);
    }

    function applySidebarLayout() {
      const aside = document.querySelector('aside');
      if (!aside) return;

      for (const section of sidebarLayout.sections) {
        const el = aside.querySelector(`[data-sidebar-section="${section.id}"]`);
        if (!el) continue;
        aside.appendChild(el);
        el.hidden = !section.visible;
      }

      const listRoot = $('listsFilterList');
      if (listRoot) {
        for (const item of sidebarLayout.lists) {
          const el = listRoot.querySelector(`[data-list-id="${item.id}"]`);
          if (!el) continue;
          listRoot.appendChild(el);
          el.hidden = !item.visible;
        }
      }

      const listsSection = aside.querySelector('[data-sidebar-section="lists"]');
      if (listsSection && !listsSection.hidden) {
        const anyListVisible = sidebarLayout.lists.some((item) => item.visible);
        if (!anyListVisible) listsSection.hidden = true;
      }
    }

    function moveSidebarItem(kind, index, delta) {
      const list = kind === 'sections' ? sidebarLayout.sections : sidebarLayout.lists;
      const target = index + delta;
      if (target < 0 || target >= list.length) return;
      const [item] = list.splice(index, 1);
      list.splice(target, 0, item);
      renderSidebarSettingsUI();
      applySidebarLayout();
    }

    function renderSidebarSettingsUI() {
      const sectionsEl = $('sidebarSectionsList');
      const listsEl = $('sidebarListsItems');
      if (!sectionsEl || !listsEl) return;

      const renderRow = (kind, item, index, labels) => {
        const li = document.createElement('li');
        li.className = 'sidebar-order-item';
        li.innerHTML = `
          <label>
            <input type="checkbox" ${item.visible ? 'checked' : ''} />
            <span>${labels[item.id]}</span>
          </label>
          <div class="order-btns">
            <button type="button" data-dir="-1" title="Move up">↑</button>
            <button type="button" data-dir="1" title="Move down">↓</button>
          </div>`;
        const checkbox = li.querySelector('input');
        checkbox.onchange = () => {
          item.visible = checkbox.checked;
          applySidebarLayout();
        };
        li.querySelectorAll('.order-btns button').forEach((btn) => {
          btn.onclick = () => moveSidebarItem(kind, index, Number(btn.dataset.dir));
        });
        return li;
      };

      sectionsEl.innerHTML = '';
      sidebarLayout.sections.forEach((item, index) => {
        sectionsEl.appendChild(renderRow('sections', item, index, SIDEBAR_SECTION_LABELS));
      });

      listsEl.innerHTML = '';
      sidebarLayout.lists.forEach((item, index) => {
        listsEl.appendChild(renderRow('lists', item, index, SIDEBAR_LIST_LABELS));
      });
    }

    function syncWatchEnabledFromPath() {
      watchSettings.enabled = !!watchSettings.watchPath;
    }

    async function loadWatchSettings() {
      const saved = await dbGet('meta', WATCH_SETTINGS_KEY);
      if (saved) {
        watchSettings = {
          watchPath: saved.watchPath || '',
          enabled: false,
        };
        syncWatchEnabledFromPath();
      }
    }

    async function saveWatchSettings() {
      syncWatchEnabledFromPath();
      await dbSet('meta', WATCH_SETTINGS_KEY, watchSettings);
    }

    function updateWatchStatusUI(active, message) {
      watchStatus.textContent = message;
      watchStatus.classList.toggle('active', active);
      watchStatus.classList.toggle('inactive', !active);
    }

    function refreshSettingsUI() {
      const path = watchSettings.watchPath;
      watchFolderPath.textContent = path || 'No watch folder selected';
      watchFolderPath.title = path || '';
      updateLibraryControls();
      $('pickWatchFolderBtn').disabled = !isTauri;
      $('clearWatchFolderBtn').hidden = !path;
      $('clearWatchFolderBtn').disabled = !isTauri;
      if (!isTauri) {
        updateWatchStatusUI(false, 'Folder monitoring requires the desktop app');
      } else if (!path) {
        updateWatchStatusUI(false, 'Monitoring is off');
      }
      renderSidebarSettingsUI();
      refreshTrashStatus();
    }

    async function applyWatchSettings() {
      if (!isTauri) return;
      syncWatchEnabledFromPath();
      await saveWatchSettings();
      if (!watchSettings.watchPath) {
        await invoke('stop_folder_watch');
        updateWatchStatusUI(false, 'Monitoring is off');
        return;
      }
      if (!rootPath) {
        await dialogAlert({
          title: 'Folder monitoring',
          message: 'Choose your main library folder first.',
        });
        updateWatchStatusUI(false, 'Select a library folder to enable monitoring');
        return;
      }
      try {
        await invoke('start_folder_watch', {
          watchPath: watchSettings.watchPath,
          libraryPath: rootPath,
        });
        updateWatchStatusUI(true, `Watching ${watchSettings.watchPath.split(/[/\\]/).pop()} (including subfolders)`);
      } catch (err) {
        refreshSettingsUI();
        updateWatchStatusUI(false, 'Failed to start monitoring');
        await dialogAlert({
          title: 'Folder monitoring',
          message: typeof err === 'string' ? err : 'Could not start folder watch.',
        });
      }
    }

    async function syncWatchStatusFromBackend() {
      if (!isTauri) return;
      try {
        const status = await invoke('get_folder_watch_status');
        if (status.active) {
          updateWatchStatusUI(true, `Watching ${status.watch_path?.split(/[/\\]/).pop() || 'folder'} (including subfolders)`);
        } else if (watchSettings.watchPath) {
          updateWatchStatusUI(false, 'Monitoring is off');
        } else {
          updateWatchStatusUI(false, 'Monitoring is off');
        }
      } catch {
        updateWatchStatusUI(false, 'Could not read watch status');
      }
    }

    async function restartWatchIfEnabled() {
      if (!isTauri || !watchSettings.watchPath || !rootPath) return;
      try {
        await invoke('start_folder_watch', {
          watchPath: watchSettings.watchPath,
          libraryPath: rootPath,
        });
        updateWatchStatusUI(
          true,
          `Watching ${watchSettings.watchPath.split(/[/\\]/).pop()} (including subfolders)`,
        );
      } catch (err) {
        console.warn('Could not restart folder watch:', err);
      }
    }

    async function pickWatchFolder() {
      if (!isTauri) return;
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Choose folder to monitor for new models',
      });
      if (!selected) return;
      watchSettings.watchPath = selected;
      syncWatchEnabledFromPath();
      refreshSettingsUI();
      await applyWatchSettings();
    }

    async function clearWatchFolder() {
      watchSettings.watchPath = '';
      syncWatchEnabledFromPath();
      refreshSettingsUI();
      await applyWatchSettings();
    }

    function openSettings() {
      refreshSettingsUI();
      syncWatchStatusFromBackend();
      settingsModal.classList.add('open');
    }

    function closeSettings() {
      settingsModal.classList.remove('open');
    }

    function openShortcuts() {
      shortcutsModal?.classList.add('open');
    }

    function closeShortcuts() {
      shortcutsModal?.classList.remove('open');
    }

    function toggleShortcuts() {
      if (shortcutsModal?.classList.contains('open')) closeShortcuts();
      else openShortcuts();
    }

    function showActionToast(message, { actionLabel = '', onAction = null, duration = 2200 } = {}) {
      const el = $('actionToast');
      const textEl = $('actionToastText');
      const actionEl = $('actionToastAction');
      if (!el || !message) return;

      textEl.textContent = message;
      const actionable = !!(actionLabel && onAction);
      el.classList.toggle('has-action', actionable);
      if (actionable) {
        actionEl.textContent = actionLabel;
        actionEl.hidden = false;
        actionEl.onclick = () => {
          hideActionToast();
          onAction();
        };
      } else {
        actionEl.hidden = true;
        actionEl.onclick = null;
      }

      el.hidden = false;
      clearTimeout(actionToastTimer);
      actionToastTimer = setTimeout(hideActionToast, duration);
    }

    function hideActionToast() {
      clearTimeout(actionToastTimer);
      const el = $('actionToast');
      if (!el) return;
      el.hidden = true;
      el.classList.remove('has-action');
      const actionEl = $('actionToastAction');
      if (actionEl) {
        actionEl.hidden = true;
        actionEl.onclick = null;
      }
    }

    // ── In-app dialogs ────────────────────────────────────────────────────
    // WKWebView on macOS (which Tauri uses) does not implement the native
    // alert/confirm/prompt panels, so those calls silently do nothing and
    // prompt() always returns null. Everything below replaces them with a
    // single in-app modal.
    let activeDialogResolve = null;
    let dialogAcceptValue = null;

    function closeDialog(result) {
      const resolve = activeDialogResolve;
      activeDialogResolve = null;
      $('dialogModal')?.classList.remove('open');
      if (resolve) resolve(result);
    }

    /**
     * Shows the dialog and resolves with the input value when `withInput` is
     * set, or with an empty string for confirmation dialogs. Resolves with
     * null when the dialog is cancelled.
     */
    function presentDialog({
      title = 'STL Library',
      label = '',
      value = '',
      message = '',
      error = '',
      confirmLabel = 'OK',
      cancelLabel = 'Cancel',
      withInput = false,
      withCancel = true,
      danger = false,
      acceptValue,
    } = {}) {
      return new Promise((resolve) => {
        const modalEl = $('dialogModal');
        const input = $('dialogInput');
        if (!modalEl || !input) {
          resolve(null);
          return;
        }
        // Replace any dialog that is already open.
        if (activeDialogResolve) closeDialog(null);

        const labelEl = $('dialogLabel');
        $('dialogTitle').textContent = title;
        labelEl.textContent = label;
        labelEl.hidden = !(withInput && label);
        input.hidden = !withInput;
        input.value = value;
        const messageEl = $('dialogMessage');
        messageEl.textContent = message;
        messageEl.hidden = !message;
        const errorEl = $('dialogError');
        errorEl.textContent = error;
        errorEl.hidden = !error;
        const cancelBtn = $('dialogCancel');
        cancelBtn.hidden = !withCancel;
        cancelBtn.textContent = cancelLabel;
        const submitBtn = $('dialogSubmit');
        submitBtn.textContent = confirmLabel;
        submitBtn.classList.toggle('danger', !!danger);

        dialogAcceptValue = acceptValue === undefined ? null : acceptValue;
        activeDialogResolve = resolve;
        modalEl.classList.add('open');

        if (withInput) {
          input.focus();
          input.select();
        } else {
          submitBtn.focus();
        }
      });
    }

    function promptText(options) {
      return presentDialog({ ...options, withInput: true });
    }

    async function dialogAlert({ title = 'STL Library', message = '' } = {}) {
      await presentDialog({
        title,
        message,
        confirmLabel: 'OK',
        withCancel: false,
        acceptValue: '',
      });
    }

    async function dialogConfirm({
      title = 'STL Library',
      message = '',
      confirmLabel = 'OK',
      cancelLabel = 'Cancel',
      danger = false,
    } = {}) {
      const result = await presentDialog({
        title,
        message,
        confirmLabel,
        cancelLabel,
        danger,
        acceptValue: '',
      });
      return result !== null;
    }

    const dialogInput = $('dialogInput');
    $('dialogForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!activeDialogResolve) return;
      const value = dialogInput.hidden ? (dialogAcceptValue ?? '') : dialogInput.value;
      closeDialog(value);
    });
    $('dialogCancel')?.addEventListener('click', () => closeDialog(null));
    $('dialogModal')?.addEventListener('pointerdown', (e) => {
      if (e.target === $('dialogModal')) closeDialog(null);
    });

    async function saveAllSettings() {
      await saveSidebarLayout();
      applySidebarLayout();
      await applyWatchSettings();
      closeSettings();
    }

    function importNoticeCopy(paths, source) {
      const count = paths.length;
      const firstName = String(paths[0] || 'Model').split(/[/\\]/).pop() || 'Model';
      const from3mf = is3mfFileName(firstName) || is3mfFileName(source);
      if (count === 1) {
        return {
          title: from3mf ? `Imported ${firstName}` : 'STL imported',
          body: `${firstName} was added to your library`,
        };
      }
      return {
        title: 'Models imported',
        body: `${count} models were added to your library`,
      };
    }

    function showImportToast(paths, source) {
      const { title, body } = importNoticeCopy(paths, source);
      if (importToastTitle) {
        importToastTitle.textContent = title;
      }
      importToastText.textContent = body;
      importToast.hidden = false;
      clearTimeout(importToastTimer);
      importToastTimer = setTimeout(() => {
        importToast.hidden = true;
      }, 8000);
    }

    async function focusAppWindow() {
      if (!isTauri) {
        window.focus();
        return;
      }
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        await win.show();
        await win.unminimize();
        await win.setFocus();
      } catch (err) {
        console.warn('Could not focus window:', err);
      }
    }

    function commonParentFolder(ids) {
      const folders = ids.map((id) => getDirname(id));
      if (!folders.length) return null;
      if (folders.every((f) => f === folders[0])) return folders[0];
      // Find longest common prefix of folder paths
      const parts = folders.map((f) => (f ? f.split('/') : []));
      const minLen = Math.min(...parts.map((p) => p.length));
      const common = [];
      for (let i = 0; i < minLen; i++) {
        const seg = parts[0][i];
        if (parts.every((p) => p[i] === seg)) common.push(seg);
        else break;
      }
      return common.length ? common.join('/') : null;
    }

    function flashImportedCards(ids) {
      clearTimeout(importFlashTimer);
      document.querySelectorAll('.card.import-flash').forEach((el) => el.classList.remove('import-flash'));
      for (const id of ids) {
        cardElements.get(id)?.classList.add('import-flash');
      }
      // Folder cards: flash if all their models are in the selection and we're at overview
      grid.querySelectorAll('.card.folder-card').forEach((card) => {
        const folderIds = idsForMarqueeCard(card);
        if (folderIds.length && folderIds.every((id) => ids.includes(id))) {
          card.classList.add('import-flash');
        }
      });
      importFlashTimer = setTimeout(() => {
        document.querySelectorAll('.card.import-flash').forEach((el) => el.classList.remove('import-flash'));
      }, 2200);
    }

    async function showImportedFiles(ids = recentImportIds) {
      const targets = (ids || []).filter(Boolean);
      if (!targets.length) return;

      await focusAppWindow();
      importToast.hidden = true;

      // Clear filters so imports are visible
      activeCategory = 'all';
      activeTag = null;
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      document.querySelectorAll('.view-filter').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.category === 'all');
      });
      renderTagFilters();
      adoptSortPrefsForCurrentView();

      const parent = commonParentFolder(targets);
      activePathPrefix = parent; // '' for root files, null would be "all groups" overview with folders
      // For root-only imports, show library overview (null) so root cards appear;
      // for a shared subfolder, drill into that folder.
      if (parent === '') activePathPrefix = null;
      renderPathFilters();
      updateFolderNav();
      renderGrid();

      // Select whatever is currently visible; for folder-level overview with nested
      // imports in one child folder, open that folder instead.
      const visible = new Set(getFilteredFiles().map((f) => f.id));
      let selectable = targets.filter((id) => visible.has(id));
      if (!selectable.length && parent && parent !== '') {
        openFolderView(parent);
        selectable = targets.filter((id) => files.some((f) => f.id === id));
      } else if (!selectable.length) {
        // Nested under different folders — open first file's folder
        const firstFolder = getDirname(targets[0]);
        if (firstFolder) openFolderView(firstFolder);
        selectable = targets.filter((id) => getDirname(id) === (firstFolder || ''));
      }

      setSelection(selectable.length ? selectable : targets);
      requestAnimationFrame(() => {
        const first = selectable[0] || targets[0];
        const card = cardElements.get(first)
          || [...grid.querySelectorAll('.card.folder-card')].find((c) => idsForMarqueeCard(c).includes(first));
        card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        flashImportedCards(selectable.length ? selectable : targets);
      });
    }

    async function sendImportNotification(paths, source) {
      if (!isTauri || !notificationApi) return;
      try {
        const { isPermissionGranted, requestPermission } = await notificationApi;
        let granted = await isPermissionGranted();
        if (!granted) {
          granted = (await requestPermission()) === 'granted';
        }
        if (!granted) return;

        const { title, body } = importNoticeCopy(paths, source);

        // Use the Web Notification API so we can handle clicks on desktop.
        const note = new Notification(title, {
          body,
          tag: 'stl-import',
          data: { ids: [...paths] },
        });
        note.onclick = () => {
          note.close();
          showImportedFiles(paths);
        };
      } catch (err) {
        console.warn('Notification failed:', err);
      }
    }

    async function flushPendingImports() {
      pendingImportFlushTimer = null;
      const paths = [...new Set(pendingImportPaths)];
      pendingImportPaths = [];
      if (!paths.length) return;

      // Prefer the latest source from the batch if present on last event — stored separately
      const source = flushPendingImports._lastSource || null;
      flushPendingImports._lastSource = null;

      if (rootPath || rootHandle) {
        await scanAndRender();
      }

      // Resolve to ids that exist after scan (library-relative paths)
      const ids = paths.filter((p) => files.some((f) => f.id === p || f.path === p));
      recentImportIds = ids.length ? ids : paths;
      showImportToast(recentImportIds, source);
      await sendImportNotification(recentImportIds, source);
    }

    function queueImportedFile(relativePath, source) {
      if (!relativePath) return;
      pendingImportPaths.push(relativePath);
      flushPendingImports._lastSource = source || flushPendingImports._lastSource || null;
      clearTimeout(pendingImportFlushTimer);
      pendingImportFlushTimer = setTimeout(() => {
        flushPendingImports();
      }, 450);
    }

    function rememberImportTime(relativePath) {
      const id = String(relativePath || '').replace(/\\/g, '/');
      if (!id || getMeta(id).importedAt) return;
      setMetaQuiet(id, { importedAt: Date.now() });
    }

    async function handleStlImported(payload) {
      const raw = payload?.name || '';
      if (!raw) return;
      const path = String(raw).replace(/\\/g, '/');
      rememberImportTime(path);
      queueImportedFile(path, payload?.source);
    }

    async function initFolderWatch() {
      if (!isTauri) return;
      const { listen } = await import('@tauri-apps/api/event');
      await listen('stl-imported', (event) => {
        handleStlImported(event.payload);
      });
      await listen('stl-import-failed', (event) => {
        const payload = event.payload;
        console.warn('Import failed:', payload);
        dialogAlert({
          title: 'Import failed',
          message: `Could not import ${payload?.name || 'file'}: ${payload?.error || 'Unknown error'}`,
        });
      });
      await loadWatchSettings();
      if (watchSettings.watchPath && rootPath) {
        try {
          await invoke('start_folder_watch', {
            watchPath: watchSettings.watchPath,
            libraryPath: rootPath,
          });
          updateWatchStatusUI(
            true,
            `Watching ${watchSettings.watchPath.split(/[/\\]/).pop()} (including subfolders)`,
          );
        } catch (err) {
          console.warn('Could not restore folder watch:', err);
        }
      }
    }

    let handlingOpenPaths = false;
    const queuedOpenPaths = [];
    const recentOpenKeys = new Set();

    async function ensureLibraryForOpen() {
      if (rootPath && (await invoke('folder_exists', { path: rootPath }))) {
        return rootPath;
      }
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Choose STL folder',
      });
      if (!selected) {
        await dialogAlert({
          title: 'Import models',
          message: 'Choose a library folder to import opened models.',
        });
        return null;
      }
      rootPath = selected;
      rootHandle = null;
      await saveRootPath(rootPath);
      setFolderDisplay(folderLabel(), rootPath);
      emptyState.innerHTML = INITIAL_EMPTY_HTML;
      $('pickFolderBtn2').onclick = pickFolder;
      await scanAndRender();
      await restartWatchIfEnabled();
      return rootPath;
    }

    async function handleOpenWithPaths(paths, { moveSource = true } = {}) {
      const list = [...new Set((paths || []).filter(Boolean))].filter((p) => {
        if (recentOpenKeys.has(p)) return false;
        recentOpenKeys.add(p);
        setTimeout(() => recentOpenKeys.delete(p), 8000);
        return true;
      });
      if (!list.length) return;
      if (handlingOpenPaths) {
        queuedOpenPaths.push(...list.map((path) => ({ path, moveSource })));
        return;
      }
      handlingOpenPaths = true;
      try {
        const library = await ensureLibraryForOpen();
        if (!library) return;
        await invoke('import_opened_stls', { paths: list, library, moveSource });
      } catch (err) {
        console.error(err);
        await dialogAlert({
          title: 'Import failed',
          message: typeof err === 'string' ? err : (err?.message || 'Could not import opened model.'),
        });
      } finally {
        handlingOpenPaths = false;
        if (queuedOpenPaths.length) {
          const moveNext = queuedOpenPaths[0].moveSource;
          const next = [];
          while (queuedOpenPaths.length && queuedOpenPaths[0].moveSource === moveNext) {
            next.push(queuedOpenPaths.shift().path);
          }
          await handleOpenWithPaths(next, { moveSource: moveNext });
        }
      }
    }

    async function initOpenWithHandler() {
      if (!isTauri) return;
      const { listen } = await import('@tauri-apps/api/event');
      await listen('stl-open-request', (event) => {
        handleOpenWithPaths(event.payload?.paths || []);
      });
      const pending = await invoke('take_pending_open_paths');
      await handleOpenWithPaths(pending);
    }

    function isOsModelFilePath(p) {
      return /\.(stl|3mf)$/i.test(String(p || ''));
    }

    function normalizeOsPath(p) {
      return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    }

    function isAlreadyInLibrary(filePath, libraryRoot) {
      if (!libraryRoot) return false;
      const file = normalizeOsPath(filePath).toLowerCase();
      const root = normalizeOsPath(libraryRoot).toLowerCase();
      if (!file || !root) return false;
      return file === root || file.startsWith(`${root}/`);
    }

    async function initOsFileDrop() {
      if (!isTauri) return;
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      await getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload?.type !== 'drop') return;
        const raw = event.payload.paths || [];
        if (!raw.length) return;
        const models = raw.filter((p) => isOsModelFilePath(p) && !isAlreadyInLibrary(p, rootPath));
        if (!models.length) return;
        handleOpenWithPaths(models, { moveSource: false });
      });
    }

    // ── Modal detail view ─────────────────────────────────────────────────
    function showModalPreviewLoading(message = 'Loading preview…') {
      const el = $('modalPreviewLoading');
      if (!el) return;
      const text = el.querySelector('span');
      if (text) text.textContent = message;
      el.hidden = false;
    }

    function hideModalPreviewLoading() {
      const el = $('modalPreviewLoading');
      if (el) el.hidden = true;
    }

    function waitForPaint() {
      return new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
    }

    function stopModalAnim() {
      if (modalAnimId) cancelAnimationFrame(modalAnimId);
      modalAnimId = null;
      if (modalControls && modalControlsChange) {
        modalControls.removeEventListener('change', modalControlsChange);
      }
      modalControlsChange = null;
      if (modalRenderer) {
        modalRenderer.dispose();
        modalRenderer = null;
      }
      modalViewport.innerHTML = '';
      modalScene = null;
      modalCamera = null;
      modalControls = null;
      modalMesh = null;
      modalGrid = null;
      modalLights = null;
    }

    function getOpenFolderFiles() {
      if (!openFolderKey) return [];
      if (openFolderFiles?.length) return openFolderFiles;
      const filtered = getFilteredFiles();
      const { childFolders } = getLevelContents(filtered, activePathPrefix);
      const group = childFolders.find((g) => g.key === openFolderKey);
      return group?.files || files.filter((f) => {
        const dir = getFileFolder(f);
        return dir === openFolderKey || dir.startsWith(`${openFolderKey}/`);
      });
    }

    function getModalTargetIds() {
      if (openFolderKey) return getOpenFolderFiles().map((f) => f.id);
      return openFileId ? [openFileId] : [];
    }

    function isFolderModal() {
      return !!openFolderKey;
    }

    function isHttpUrl(value) {
      try {
        const parsed = new URL(String(value || '').trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }

    function readModalNotesPatch() {
      return {
        filament: ($('modalFilament')?.value || '').trim(),
        layerHeight: ($('modalLayerHeight')?.value || '').trim(),
        sourceUrl: ($('modalSourceUrl')?.value || '').trim(),
        notes: ($('modalNotes')?.value || '').trim(),
      };
    }

    function updateModalSourceLink() {
      const btn = $('modalOpenSource');
      if (!btn) return;
      btn.hidden = !isHttpUrl($('modalSourceUrl')?.value);
    }

    function fillModalNotes(meta) {
      const filament = $('modalFilament');
      const layerHeight = $('modalLayerHeight');
      const sourceUrl = $('modalSourceUrl');
      const notes = $('modalNotes');
      if (filament) filament.value = meta.filament || '';
      if (layerHeight) layerHeight.value = meta.layerHeight || '';
      if (sourceUrl) sourceUrl.value = meta.sourceUrl || '';
      if (notes) notes.value = meta.notes || '';
      updateModalSourceLink();
    }

    function persistModalNotes() {
      if (!openFileId || openFolderKey || !$('modalFilament')) return;
      const patch = readModalNotesPatch();
      const meta = getMeta(openFileId);
      if (
        meta.filament === patch.filament
        && meta.layerHeight === patch.layerHeight
        && meta.sourceUrl === patch.sourceUrl
        && meta.notes === patch.notes
      ) return;
      setMetaQuiet(openFileId, patch);
    }

    async function openModal(fileId) {
      const file = files.find((f) => f.id === fileId);
      if (!file) return;

      persistModalNotes();
      const token = ++modalLoadToken;
      openFileId = fileId;
      openFolderKey = null;
      openFolderFiles = null;

      const meta = getMeta(fileId);
      modalTitle.textContent = file.name;
      modalCategory.value = meta.category || '';
      fillModalNotes(meta);
      renderModalTags(meta.tags);
      updateModalPrintActions(fileId);
      updateModalChrome();
      updateModalNavUi();
      modal.classList.add('open');
      showModalPreviewLoading(is3mfFileName(file.name) ? 'Loading 3MF preview…' : 'Loading preview…');
      stopModalAnim();
      await waitForPaint();
      if (token !== modalLoadToken) return;

      const w = modalViewport.clientWidth || 800;
      const h = modalViewport.clientHeight || 500;

      const style = getPreviewStyle();
      modalScene = new THREE.Scene();
      modalScene.background = new THREE.Color(style.background);

      const camera = new THREE.PerspectiveCamera(45, w / h, 0.01, 10000);
      modalCamera = camera;

      try {
        const buffer = await loadSTLArrayBuffer(file, PREVIEW_TRIANGLES_MODAL);
        if (token !== modalLoadToken) return;
        showModalPreviewLoading('Rendering…');
        await waitForPaint();
        if (token !== modalLoadToken) return;
        const loader = new STLLoader();
        const geometry = loader.parse(buffer);
        const triCount = (geometry.attributes.position?.count || 0) / 3;
        const heavy = triCount > 120_000;
        if (!heavy) geometry.computeVertexNormals();
        geometry.center();

        modalViewport.innerHTML = '';
        modalRenderer = new THREE.WebGLRenderer({ antialias: !heavy, alpha: false });
        modalRenderer.setClearColor(style.background, 1);
        modalRenderer.setSize(w, h);
        modalRenderer.setPixelRatio(heavy ? 1 : Math.min(window.devicePixelRatio, 2));
        modalViewport.appendChild(modalRenderer.domElement);

        modalLights = applyPreviewLights(modalScene, style);

        modalControls = new OrbitControls(camera, modalRenderer.domElement);
        modalControls.enableDamping = !heavy;

        const material = previewMaterial(style);
        if (is3mfFileName(file.name)) material.side = THREE.DoubleSide;
        if (heavy) {
          material.flatShading = true;
          material.needsUpdate = true;
        }
        modalMesh = new THREE.Mesh(geometry, material);
        modalScene.add(modalMesh);
        modalGrid = replacePreviewGrid(modalScene, style);

        const center = fitCamera(camera, modalMesh);
        modalControls.target.copy(center);

        const renderOnce = () => {
          if (token !== modalLoadToken || !modalRenderer) return;
          modalRenderer.render(modalScene, camera);
        };

        if (heavy) {
          modalControlsChange = renderOnce;
          modalControls.addEventListener('change', renderOnce);
          renderOnce();
        } else {
          function animate() {
            if (token !== modalLoadToken) return;
            modalAnimId = requestAnimationFrame(animate);
            modalControls.update();
            modalRenderer.render(modalScene, camera);
          }
          animate();
        }
        hideModalPreviewLoading();
      } catch (err) {
        if (token !== modalLoadToken) return;
        hideModalPreviewLoading();
        modalViewport.innerHTML = `<p style="padding:2rem;color:#ffb4b4">Failed to load: ${err.message}</p>`;
      }
    }

    async function openFolderModal(group) {
      persistModalNotes();
      const token = ++modalLoadToken;
      openFileId = null;
      openFolderKey = group.key;
      openFolderFiles = group.files;

      modalTitle.textContent = group.label || group.key;
      hideModalPreviewLoading();
      stopModalAnim();

      const cats = new Set(group.files.map((f) => getMeta(f.id).category || ''));
      modalCategory.value = cats.size === 1 ? [...cats][0] : '';

      const tagSet = new Set();
      for (const f of group.files) {
        getMeta(f.id).tags.forEach((t) => tagSet.add(t));
      }
      renderModalTags([...tagSet]);
      updateModalPrintActions(null);
      updateModalChrome();
      updateModalNavUi();
      modal.classList.add('open');

      const showMore = group.files.length > FOLDER_PREVIEW_MAX;
      const previewCount = showMore
        ? FOLDER_PREVIEW_MAX - 1
        : Math.min(group.files.length, FOLDER_PREVIEW_MAX);
      const previews = group.files.slice(0, previewCount);
      const layoutClass = folderPreviewLayoutClass(previewCount, showMore);
      const extra = group.files.length - previewCount;

      if (!group.files.length) {
        modalViewport.innerHTML = `<div class="modal-folder-empty">Empty folder</div>`;
        return;
      }

      modalViewport.innerHTML = `
        <div class="modal-folder-preview ${layoutClass}" id="modalFolderPreview">
          ${previews.map((f) => `
            <div class="modal-folder-tile" data-file-id="${f.id}" title="${f.name}">
              <img alt="" />
              <span class="tile-name">${f.name}</span>
            </div>`).join('')}
          ${showMore ? `<div class="modal-folder-more">+${extra}</div>` : ''}
        </div>`;

      const tiles = [...modalViewport.querySelectorAll('.modal-folder-tile')];
      await Promise.all(tiles.map(async (tile) => {
        if (token !== modalLoadToken) return;
        const id = tile.getAttribute('data-file-id');
        const img = tile.querySelector('img');
        if (!id || !img) return;
        try {
          const cached = await dbGet('thumbnails', thumbCacheKey(id))
            || await dbGet('thumbnails', id);
          if (token !== modalLoadToken) return;
          if (cached) img.src = cached;
        } catch {
          /* ignore */
        }
      }));

      tiles.forEach((tile) => {
        tile.addEventListener('click', () => {
          const id = tile.getAttribute('data-file-id');
          if (id) openModal(id);
        });
      });
    }

    function updateModalChrome() {
      const openFolderBtn = $('modalOpenFolder');
      const bambuBtn = $('modalOpenBambu');
      const prusaBtn = $('modalOpenPrusa');
      const hideSlicer = !isTauri || isFolderModal() || !openFileId;
      if (openFolderBtn) openFolderBtn.hidden = !isFolderModal();
      if (bambuBtn) bambuBtn.hidden = hideSlicer;
      if (prusaBtn) prusaBtn.hidden = hideSlicer;
      const notesBlock = $('modalNotesBlock');
      if (notesBlock) notesBlock.hidden = isFolderModal();
      modalTagInput.placeholder = isFolderModal() ? 'Tag all models…' : 'Add tag…';
    }

    function getModalNavList() {
      if (activeCategory === 'duplicates') {
        return getFilteredFiles().map((f) => ({ kind: 'file', id: f.id }));
      }
      const filtered = getFilteredFiles();
      const { directFiles, childFolders } = getLevelContents(filtered, activePathPrefix);
      return [
        ...childFolders.map((g) => ({
          kind: 'folder',
          key: g.key,
          label: g.label,
          files: g.files,
        })),
        ...directFiles.map((f) => ({ kind: 'file', id: f.id })),
      ];
    }

    function updateModalNavUi() {
      const prevBtn = $('modalPrev');
      const nextBtn = $('modalNext');
      const hint = $('modalNavHint');
      if (!prevBtn || !nextBtn) return;

      const list = getModalNavList();
      let idx = -1;
      if (openFolderKey) {
        idx = list.findIndex((item) => item.kind === 'folder' && item.key === openFolderKey);
      } else if (openFileId) {
        idx = list.findIndex((item) => item.kind === 'file' && item.id === openFileId);
      }
      const multi = list.length > 1 && idx >= 0;
      prevBtn.disabled = !multi;
      nextBtn.disabled = !multi;
      if (hint) {
        if (idx >= 0) {
          hint.hidden = false;
          const kind = list[idx]?.kind === 'folder' ? 'folder' : 'model';
          hint.textContent = `${idx + 1} / ${list.length} · ${kind}`;
        } else {
          hint.hidden = true;
          hint.textContent = '';
        }
      }
    }

    function navigateModal(delta) {
      if (!modal.classList.contains('open')) return;
      const list = getModalNavList();
      if (list.length < 2) return;
      let idx = -1;
      if (openFolderKey) {
        idx = list.findIndex((item) => item.kind === 'folder' && item.key === openFolderKey);
      } else if (openFileId) {
        idx = list.findIndex((item) => item.kind === 'file' && item.id === openFileId);
      }
      if (idx < 0) return;
      const next = list[(idx + delta + list.length) % list.length];
      if (!next) return;
      if (next.kind === 'folder') openFolderModal(next);
      else openModal(next.id);
    }

    function enterOpenFolderFromModal() {
      if (!openFolderKey) return;
      const key = openFolderKey;
      closeModal();
      openFolderView(key);
    }

    function openPreviewFromSelection() {
      if (modal.classList.contains('open')) return false;
      if (settingsModal.classList.contains('open')) return false;
      if (shortcutsModal?.classList.contains('open')) return false;

      // Prefer a selected folder card if one is selected
      const selectedFolder = [...grid.querySelectorAll('.card.folder-card.selected')][0];
      if (selectedFolder?.dataset.folder != null) {
        const key = selectedFolder.dataset.folder;
        const filtered = getFilteredFiles();
        const { childFolders } = getLevelContents(filtered, activePathPrefix);
        const group = childFolders.find((g) => g.key === key);
        if (group) {
          openFolderModal(group);
          return true;
        }
      }

      if (!selectedIds.size) return false;

      // First selected in current view order; fall back to selectionAnchor / insertion order
      const nav = getModalNavList();
      const ordered = nav
        .filter((item) => item.kind === 'file' && selectedIds.has(item.id))
        .map((item) => item.id);
      const id = ordered[0]
        || (selectionAnchor && selectedIds.has(selectionAnchor) ? selectionAnchor : null)
        || [...selectedIds][0];
      if (!id) return false;
      openModal(id);
      return true;
    }

    function renderModalTags(tags) {
      modalTags.innerHTML = '';
      tags.forEach((tag) => {
        const chip = document.createElement('span');
        const special = tag === PRINT_TAGS.todo ? ' todo-tag' : tag === PRINT_TAGS.spare ? ' spare-tag' : '';
        chip.className = 'tag-chip active' + special;
        chip.textContent = tag + ' ×';
        chip.onclick = () => {
          const ids = getModalTargetIds();
          if (!ids.length) return;
          for (const id of ids) {
            const meta = getMeta(id);
            metadata[id] = { ...meta, tags: meta.tags.filter((t) => t !== tag) };
          }
          if (openFolderKey) {
            const fm = getFolderMeta(openFolderKey);
            setFolderMeta(openFolderKey, { tags: fm.tags.filter((t) => t !== tag) });
          }
          saveMeta();
          const next = tags.filter((t) => t !== tag);
          renderModalTags(next);
          renderGrid();
          updateModalPrintActions(openFileId);
        };
        modalTags.appendChild(chip);
      });
    }

    function updateModalPrintHistory(fileId) {
      const el = $('modalPrintHistory');
      if (!el) return;
      if (!fileId || isFolderModal()) {
        el.hidden = true;
        el.textContent = '';
        return;
      }
      const text = formatPrintHistory(getMeta(fileId));
      el.textContent = text;
      el.hidden = !text;
    }

    function updateModalPrintActions(fileId) {
      const todoBtn = $('modalToggleTodo');
      const spareBtn = $('modalToggleSpare');
      const doneBtn = $('modalMarkDone');
      if (isFolderModal()) {
        const folderFiles = getOpenFolderFiles();
        const allTodo = folderFiles.length > 0 && folderFiles.every((f) => isTodoItem(f.id));
        const allSpare = folderFiles.length > 0 && folderFiles.every((f) => isSpareItem(f.id));
        const anyTodo = folderFiles.some((f) => isTodoItem(f.id));
        todoBtn.textContent = allTodo ? 'Remove all from print queue' : 'Add all to print queue';
        spareBtn.textContent = allSpare ? 'Remove all from spare list' : 'Add all to spare list';
        doneBtn.hidden = !anyTodo;
        doneBtn.textContent = 'Mark all printed ✓';
        updateModalPrintHistory(null);
        return;
      }
      const onTodo = isTodoItem(fileId);
      const onSpare = isSpareItem(fileId);
      todoBtn.textContent = onTodo ? 'Remove from print queue' : 'Add to print queue';
      spareBtn.textContent = onSpare ? 'Remove from spare list' : 'Add to spare list';
      doneBtn.textContent = 'Mark printed ✓';
      doneBtn.hidden = !onTodo;
      updateModalPrintHistory(fileId);
    }

    function closeModal() {
      persistModalNotes();
      modalLoadToken += 1;
      hideModalPreviewLoading();
      modal.classList.remove('open');
      stopModalAnim();
      openFileId = null;
      openFolderKey = null;
      openFolderFiles = null;
    }

    async function openInSlicer(command, ids, label) {
      if (!isTauri || !rootPath) return;
      const relativePaths = ids
        .map((id) => files.find((f) => f.id === id)?.path)
        .filter(Boolean);
      if (!relativePaths.length) return;
      try {
        await invoke(command, { root: rootPath, relativePaths });
      } catch (err) {
        console.error(err);
        await dialogAlert({
          title: 'Could not open',
          message: typeof err === 'string' ? err : `Could not open ${label}.`,
        });
      }
    }

    async function openInBambuStudio(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      await openInSlicer('open_in_bambu_studio', list, 'Bambu Studio');
    }

    async function openInPrusaSlicer(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      await openInSlicer('open_in_prusaslicer', list, 'PrusaSlicer');
    }

    async function revealInFinder(fileId) {
      if (!isTauri || !rootPath) return;
      const file = files.find((f) => f.id === fileId);
      if (!file) return;
      try {
        await invoke('reveal_in_file_manager', { root: rootPath, relativePath: file.path });
      } catch (err) {
        console.error(err);
        await dialogAlert({
          title: 'Could not open Finder',
          message: typeof err === 'string' ? err : 'Could not open Finder.',
        });
      }
    }

    async function revealFolderInFinder(folderKey) {
      if (!isTauri || !rootPath) return;
      try {
        await invoke('reveal_folder_in_file_manager', {
          root: rootPath,
          relativeFolder: folderKey || '',
        });
      } catch (err) {
        console.error(err);
        await dialogAlert({
          title: 'Could not open Finder',
          message: typeof err === 'string' ? err : 'Could not open Finder.',
        });
      }
    }

    function applySidebarCollapsed() {
      document.body.classList.toggle('sidebar-collapsed', sidebarCollapsed);
      const btn = $('sidebarToggle');
      if (btn) {
        btn.setAttribute('aria-pressed', sidebarCollapsed ? 'true' : 'false');
        const label = sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar';
        btn.title = label;
        btn.setAttribute('aria-label', label);
      }
    }

    function toggleSidebarCollapsed() {
      sidebarCollapsed = !sidebarCollapsed;
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? '1' : '0');
      applySidebarCollapsed();
    }

    // ── Event wiring ──────────────────────────────────────────────────────
    if (isTauri) {
      $('modalOpenBambu').hidden = false;
      $('modalOpenPrusa').hidden = false;
    }

    $('modalOpenBambu').onclick = () => {
      if (!openFileId) return;
      openInBambuStudio([openFileId]);
    };

    $('modalOpenPrusa').onclick = () => {
      if (!openFileId) return;
      openInPrusaSlicer([openFileId]);
    };

    $('modalOpenFolder')?.addEventListener('click', () => enterOpenFolderFromModal());

    $('startNextPrintBtn').onclick = () => startNextPrint();
    $('startNextPrintChevron')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.currentTarget.disabled) return;
      const rect = e.currentTarget.getBoundingClientRect();
      e.currentTarget.setAttribute('aria-expanded', 'true');
      showContextMenuAt(rect.left, rect.bottom + 4, [
        {
          label: 'Use Bambu Studio',
          action: () => setNextPrintSlicer('bambu'),
        },
        {
          label: 'Use PrusaSlicer',
          action: () => setNextPrintSlicer('prusa'),
        },
      ]);
    });
    updateStartNextPrintBtn();

    $('clearSelectionBtn').onclick = clearSelection;
    $('openSelectedBtn').onclick = () => {
      const id = [...selectedIds][0];
      if (id) openModal(id);
    };

    $('backToFoldersBtn').onclick = goUpFolder;

    syncSortControls();

    const sortSelect = $('sortSelect');
    sortSelect?.addEventListener('change', (e) => setSortMode(e.target.value));
    const foldersOnTopEl = $('foldersOnTop');
    foldersOnTopEl?.addEventListener('change', (e) => setFoldersOnTop(e.target.checked));
    // Keep marquee / drag from swallowing native sort controls.
    for (const el of [sortSelect, foldersOnTopEl]) {
      el?.addEventListener('mousedown', (e) => e.stopPropagation());
      el?.addEventListener('pointerdown', (e) => e.stopPropagation());
    }

    const viewToggle = $('viewToggle');
    updateViewToggle();
    if (viewToggle) {
      $('viewGridBtn').addEventListener('click', () => setViewMode('grid'));
      $('viewListBtn').addEventListener('click', () => setViewMode('list'));
      viewToggle.addEventListener('mousedown', (e) => e.stopPropagation());
      viewToggle.addEventListener('pointerdown', (e) => e.stopPropagation());
    }

    const searchEl = $('searchInput');
    searchEl?.addEventListener('mousedown', (e) => e.stopPropagation());
    searchEl?.addEventListener('pointerdown', (e) => e.stopPropagation());

    $('sidebarToggle').onclick = toggleSidebarCollapsed;
    $('settingsBtn').onclick = openSettings;
    $('viewShortcutsBtn')?.addEventListener('click', () => {
      closeSettings();
      openShortcuts();
    });
    $('closeShortcuts')?.addEventListener('click', closeShortcuts);
    shortcutsModal?.addEventListener('click', (e) => {
      if (e.target === shortcutsModal) closeShortcuts();
    });
    $('closeSettings').onclick = closeSettings;
    settingsModal.onclick = (e) => { if (e.target === settingsModal) closeSettings(); };
    $('pickWatchFolderBtn').onclick = pickWatchFolder;
    $('clearWatchFolderBtn').onclick = clearWatchFolder;
    $('emptyTrashBtn').onclick = emptyTrash;
    $('saveSettingsBtn').onclick = saveAllSettings;

    importToast?.addEventListener('click', () => {
      if (recentImportIds.length) showImportedFiles(recentImportIds);
    });
    importToast?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (recentImportIds.length) showImportedFiles(recentImportIds);
      }
    });

    $('changeLibraryBtn')?.addEventListener('click', pickFolder);
    $('rescanLibraryBtn')?.addEventListener('click', () => scanAndRender());
    pickFolderBtn2.onclick = pickFolder;
    $('closeModal').onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };

    searchInput.oninput = (e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      updateGridStats(getFilteredFiles());
      scheduleTextFilter();
    };

    document.querySelector('aside')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.view-filter[data-category]');
      if (!btn) return;
      setViewFilter(btn.dataset.category);
    });

    modalCategory.onchange = () => {
      const ids = getModalTargetIds();
      if (!ids.length) return;
      applyCategoryToFiles(ids, modalCategory.value);
      if (isFolderModal()) updateModalPrintActions(null);
      else updateModalPrintActions(openFileId);
    };

    ['modalFilament', 'modalLayerHeight', 'modalSourceUrl', 'modalNotes'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', persistModalNotes);
      el.addEventListener('blur', persistModalNotes);
    });
    $('modalSourceUrl')?.addEventListener('input', updateModalSourceLink);
    $('modalOpenSource')?.addEventListener('click', () => {
      const url = ($('modalSourceUrl')?.value || '').trim();
      if (!isHttpUrl(url)) return;
      window.open(url, '_blank', 'noopener,noreferrer');
    });

    $('modalToggleTodo').onclick = () => {
      const ids = getModalTargetIds();
      if (!ids.length) return;
      if (isFolderModal()) {
        const folderFiles = getOpenFolderFiles();
        const allTodo = folderFiles.every((f) => isTodoItem(f.id));
        for (const id of ids) {
          const meta = getMeta(id);
          const has = meta.tags.includes(PRINT_TAGS.todo);
          if (allTodo && has) {
            metadata[id] = { ...meta, tags: meta.tags.filter((t) => t !== PRINT_TAGS.todo) };
          } else if (!allTodo && !has) {
            metadata[id] = { ...meta, tags: [...meta.tags, PRINT_TAGS.todo] };
          }
        }
        saveMeta();
      } else {
        togglePrintTag(openFileId, PRINT_TAGS.todo);
      }
      refreshModalTagsFromTargets();
      renderGrid();
      updateModalPrintActions(openFileId);
    };

    $('modalToggleSpare').onclick = () => {
      const ids = getModalTargetIds();
      if (!ids.length) return;
      if (isFolderModal()) {
        const folderFiles = getOpenFolderFiles();
        const allSpare = folderFiles.every((f) => isSpareItem(f.id));
        for (const id of ids) {
          const meta = getMeta(id);
          const has = meta.tags.includes(PRINT_TAGS.spare);
          if (allSpare && has) {
            metadata[id] = { ...meta, tags: meta.tags.filter((t) => t !== PRINT_TAGS.spare) };
          } else if (!allSpare && !has) {
            metadata[id] = { ...meta, tags: [...meta.tags, PRINT_TAGS.spare] };
          }
        }
        saveMeta();
      } else {
        togglePrintTag(openFileId, PRINT_TAGS.spare);
      }
      refreshModalTagsFromTargets();
      renderGrid();
      updateModalPrintActions(openFileId);
    };

    $('modalMarkDone').onclick = () => {
      const ids = getModalTargetIds();
      if (!ids.length) return;
      for (const id of ids) markPrinted(id);
      if (isFolderModal()) {
        refreshModalTagsFromTargets();
        updateModalPrintActions(null);
      } else {
        modalCategory.value = 'printed';
        renderModalTags(getMeta(openFileId).tags);
        updateModalPrintActions(openFileId);
      }
      renderGrid();
    };

    function refreshModalTagsFromTargets() {
      const ids = getModalTargetIds();
      const tagSet = new Set();
      for (const id of ids) getMeta(id).tags.forEach((t) => tagSet.add(t));
      renderModalTags([...tagSet]);
    }

    modalTagInput.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      const tag = e.target.value.trim().toLowerCase();
      const ids = getModalTargetIds();
      if (!tag || !ids.length) return;
      if (isFolderModal()) {
        addFolderTag(openFolderKey, getOpenFolderFiles(), tag);
      } else {
        const meta = getMeta(openFileId);
        if (!meta.tags.includes(tag)) {
          setMeta(openFileId, { tags: [...meta.tags, tag] });
        }
      }
      refreshModalTagsFromTargets();
      renderGrid();
      updateModalPrintActions(openFileId);
      e.target.value = '';
    };

    $('addTagBtn').onclick = () => {
      const tag = newTagInput.value.trim().toLowerCase();
      if (!tag) return;
      allTags.add(tag);
      newTagInput.value = '';
      saveMeta();
      renderTagFilters();
    };

    newTagInput.onkeydown = (e) => {
      if (e.key === 'Enter') $('addTagBtn').click();
    };

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (activeDialogResolve) closeDialog(null);
        else if (!contextMenu.hidden) hideContextMenu();
        else if (shortcutsModal?.classList.contains('open')) closeShortcuts();
        else if (settingsModal.classList.contains('open')) closeSettings();
        else if (modal.classList.contains('open')) closeModal();
        else clearSelection();
        return;
      }
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;

      // Cmd/Ctrl+Z restores the most recent deletion while it is still in the trash.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        if (lastTrashBatch?.length) {
          e.preventDefault();
          const entries = lastTrashBatch;
          lastTrashBatch = null;
          hideActionToast();
          restoreTrashBatch(entries);
        }
        return;
      }

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        toggleShortcuts();
        return;
      }

      if (modal.classList.contains('open')) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          navigateModal(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          navigateModal(1);
          return;
        }
        return;
      }

      if (handleInboxTriageKey(e)) return;

      if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter') {
        if (openPreviewFromSelection()) {
          e.preventDefault();
        }
      }
    });

    $('modalPrev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateModal(-1);
    });
    $('modalNext')?.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateModal(1);
    });

    initMarqueeSelect();
    initContextMenu();
    dragController = initDragDrop();

    // Prevent accidental text selection in the desktop UI; allow it in fields.
    document.addEventListener('selectstart', (e) => {
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
    }, true);

    // ── Init ──────────────────────────────────────────────────────────────
    async function initTitlebar() {
      if (!isTauri) return;
      document.body.classList.add('tauri');
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();

      // macOS draws the real window border and traffic lights.
      const isMac = /Mac/.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
      if (isMac) {
        document.body.classList.add('native-frame');
      } else {
        const controls = $('windowControls');
        controls.hidden = false;
        $('winClose').onclick = () => win.close();
        $('winMinimize').onclick = () => win.minimize();
        $('winMaximize').onclick = () => win.toggleMaximize();
      }

      // Manual drag/maximize: CSS -webkit-app-region:drag swallows dblclick,
      // and data-tauri-drag-region alone was unreliable here.
      const header = document.querySelector('header');
      header?.addEventListener('mousedown', (e) => {
        if (e.buttons !== 1) return;
        if (e.target.closest('button, input, a, .header-actions, .window-controls')) {
          return;
        }
        if (e.detail === 2) {
          e.preventDefault();
          win.toggleMaximize();
        } else {
          win.startDragging();
        }
      });
    }

    async function init() {
      setAppLoading('Starting…');
      try {
        initTheme();
        await initTitlebar();
        setAppLoading('Loading library data…');
        db = await openDB();
        thumbPool = createThumbnailPool({
          size: THUMB_SIZE,
          loadBuffer: (file) => loadSTLArrayBuffer(file, PREVIEW_TRIANGLES_THUMB),
          getPreviewStyle,
          getCached: (id) => dbGet('thumbnails', thumbCacheKey(id)),
          setCached: (id, dataUrl) => dbSet('thumbnails', thumbCacheKey(id), dataUrl),
        });
        await loadPersistedMeta();
        await loadSidebarLayout();
        applySidebarLayout();
        applySidebarCollapsed();
        renderTagFilters();
        setAppLoading('Restoring folder…');
        await tryRestoreFolder();
        await initFolderWatch();
        await initOpenWithHandler();
        await initOsFileDrop();
      } catch (err) {
        console.error('Startup failed:', err);
        const text = $('appLoadingText');
        if (text) {
          text.textContent = typeof err === 'string' ? err : (err?.message || 'Startup failed');
        }
      } finally {
        hideAppLoading();
      }
    }

    init();
  