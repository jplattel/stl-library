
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
    const FOLDER_MINI_THUMB = 96;
    const THEME_KEY = 'stl-library-theme';
    const WATCH_SETTINGS_KEY = 'watchSettings';
    const SIDEBAR_LAYOUT_KEY = 'sidebarLayout';
    const SIDEBAR_COLLAPSED_KEY = 'stl-library-sidebar-collapsed';
    const SORT_KEY = 'stl-library-sort';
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
      { value: 'favorite', label: 'Favorite' },
    ];

    /** @type {FileSystemDirectoryHandle | null} */
    let rootHandle = null;
    /** @type {string | null} */
    let rootPath = null;
    /** @type {Array<{id: string, name: string, path: string, size: number, handle?: FileSystemFileHandle}>} */
    let files = [];
    /** @type {Record<string, {category: string, tags: string[]}>} */
    let metadata = {};
    /** @type {Record<string, { tags: string[] }>} */
    let folderMetadata = {};
    /** @type {Set<string>} */
    let allTags = new Set();
    let activeCategory = 'all';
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

    function compareFiles(a, b) {
      switch (sortMode) {
        case 'created-asc':
          return (a.createdMs - b.createdMs) || a.name.localeCompare(b.name);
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
          return (b.createdMs - a.createdMs) || a.name.localeCompare(b.name);
      }
    }

    function sortFileList(list) {
      return [...list].sort(compareFiles);
    }

    function folderSortKey(group) {
      if (sortMode.startsWith('created')) {
        const times = group.files.map((f) => f.createdMs || 0);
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

    function setSortMode(mode) {
      if (!SORT_OPTIONS[mode]) return;
      sortMode = mode;
      localStorage.setItem(SORT_KEY, mode);
      const select = $('sortSelect');
      if (select && select.value !== mode) select.value = mode;
      invalidateDuplicateIndex();
      cardElements.clear();
      gridLayoutKey = '';
      renderGrid();
    }

    function getLayoutKey() {
      return `${activeCategory}\0${activeTag ?? ''}\0${activePathPrefix ?? '∅'}\0${sortMode}`;
    }

    let db = null;
    let modalScene = null;
    let modalRenderer = null;
    let modalControls = null;
    let modalAnimId = null;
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
    let sortMode = (() => {
      const saved = localStorage.getItem(SORT_KEY);
      return saved && SORT_OPTIONS[saved] ? saved : 'created-desc';
    })();
    let nextPrintSlicer = normalizeNextPrintSlicer(localStorage.getItem(NEXT_PRINT_SLICER_KEY));
    let importToastTimer = null;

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

    function setFolderDisplay(label, title = label) {
      folderPath.textContent = label;
      folderPath.title = title;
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
    const pickFolderBtn = $('pickFolderBtn');
    const pickFolderBtn2 = $('pickFolderBtn2');
    const rescanBtn = $('rescanBtn');
    const folderPath = $('folderPath');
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

    function getPreviewBackground() {
      return document.documentElement.dataset.theme === 'light' ? 0xe4e8f0 : 0x141824;
    }

    function thumbCacheKey(id) {
      const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      return `${theme}:${id}`;
    }

    function applyTheme(theme) {
      document.documentElement.dataset.theme = theme;
      localStorage.setItem(THEME_KEY, theme);
      if (themeToggle) {
        themeToggle.textContent = theme === 'dark' ? '☀' : '🌙';
        const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
        themeToggle.title = label;
        themeToggle.setAttribute('aria-label', label);
      }
      if (thumbPool) {
        thumbPool.invalidateForTheme();
        generateThumbnailsBatch(true);
      }
      if (modal?.classList.contains('open')) {
        if (openFileId) openModal(openFileId);
        else if (openFolderKey) {
          const group = {
            key: openFolderKey,
            label: openFolderKey.split('/').pop() || openFolderKey,
            files: getOpenFolderFiles(),
          };
          openFolderModal(group);
        }
      }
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
        } else if (name.toLowerCase().endsWith('.stl')) {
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
        rescanBtn.disabled = false;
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
        rescanBtn.disabled = false;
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
      rescanBtn.disabled = false;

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
      rescanBtn.disabled = true;
      pickFolderBtn.textContent = 'Scanning…';
      if (!appReady) setAppLoading('Scanning models…');
      else {
        emptyState.hidden = false;
        grid.hidden = true;
        emptyState.innerHTML = `
          <div class="app-loading-spinner" style="margin:0 auto 1rem" aria-hidden="true"></div>
          <h2>Scanning library…</h2>
          <p>Reading STL files from your folder.</p>`;
      }
      try {
        if (isTauri && rootPath) {
          files = (await invoke('scan_stl_folder', { root: rootPath })).map(normalizeFile);
        } else {
          files = (await scanDirectory(rootHandle)).map(normalizeFile);
        }
        cardElements.clear();
        gridLayoutKey = '';
        pickFolderBtn.textContent = 'Change folder';
        rescanBtn.disabled = false;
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
        pickFolderBtn.textContent = rootPath || rootHandle ? 'Change folder' : 'Choose folder';
        rescanBtn.disabled = !(rootPath || rootHandle);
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

    async function loadSTLArrayBuffer(file) {
      if (isTauri && rootPath) {
        const bytes = await invoke('read_stl_file', { root: rootPath, relativePath: file.path });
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
      const { directFiles, childFolders } = getLevelContents(filtered, activePathPrefix);
      const targets = [...directFiles];
      for (const group of childFolders) {
        for (const f of group.files.slice(0, FOLDER_PREVIEW_MAX)) {
          targets.push(f);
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

    function closeFolderView() {
      activePathPrefix = null;
      renderPathFilters();
      updateFolderNav();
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
    function getMeta(fileId) {
      return metadata[fileId] || { category: '', tags: [] };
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

    function markPrinted(fileId) {
      const meta = getMeta(fileId);
      const tags = meta.tags.filter((t) => t !== PRINT_TAGS.todo);
      setMeta(fileId, { category: 'printed', tags });
    }

    function isInboxItem(fileId) {
      const meta = getMeta(fileId);
      return !meta.category && meta.tags.length === 0;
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
      if (category === 'duplicates') {
        activePathPrefix = null;
        renderPathFilters();
        updateFolderNav();
      }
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

    function formatBytes(n) {
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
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

    function buildFolderCard(group) {
      const { key, label, pathTitle, files: groupFiles } = group;
      const fm = getFolderMeta(key);
      const showMore = groupFiles.length > FOLDER_PREVIEW_MAX;
      const previewCount = showMore
        ? FOLDER_PREVIEW_MAX - 1
        : Math.min(groupFiles.length, FOLDER_PREVIEW_MAX);
      const previews = groupFiles.slice(0, previewCount);
      const extra = groupFiles.length - previewCount;
      const layoutClass = folderPreviewLayoutClass(previewCount, showMore);
      const cellCount = previewCount + (showMore ? 1 : 0);
      const fillTo = layoutClass === 'layout-4' ? 4
        : layoutClass === 'layout-6' ? 6
        : layoutClass === 'layout-5' ? 5
        : cellCount;
      const emptyCount = Math.max(0, fillTo - cellCount);

      const card = document.createElement('article');
      card.className = 'card folder-card';
      card.dataset.folder = key;

      const slots = previews.map((f) => `
        <div class="folder-mini-preview">
          <canvas data-thumb-id="${f.id}" width="${FOLDER_MINI_THUMB}" height="${FOLDER_MINI_THUMB}"></canvas>
          <div class="loading" hidden>…</div>
        </div>`).join('');

      const moreCell = showMore
        ? `<div class="folder-preview-more">+${extra}</div>`
        : '';

      const emptyCells = emptyCount > 0
        ? '<div class="folder-mini-preview folder-mini-empty"></div>'.repeat(emptyCount)
        : '';

      const tagsHtml = fm.tags.map((t) => `<span class="tag-chip folder-tag" data-tag="${t}">${t} ×</span>`).join('');

      card.innerHTML = `
        <div class="folder-preview-grid ${layoutClass}">
          ${slots}${moreCell}${emptyCells}
        </div>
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
      grid.classList.toggle('folder-cards-grid', false);
      grid.classList.toggle('model-cards-grid', true);
      grid.classList.toggle('duplicates-grid', true);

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
      grid.classList.toggle('duplicates-grid', false);
      if (!reuseCards) {
        grid.innerHTML = '';
      } else {
        grid.replaceChildren();
      }

      grid.classList.toggle('folder-cards-grid', true);
      grid.classList.toggle('model-cards-grid', false);

      const fragment = document.createDocumentFragment();
      const { directFiles, childFolders } = getLevelContents(filtered, activePathPrefix);

      for (const group of childFolders) {
        fragment.appendChild(buildFolderCard(group));
      }
      for (const f of directFiles) {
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
        if (activeCategory === 'uncategorized' && meta.category) return false;
        if (activeCategory !== 'all' && activeCategory !== 'uncategorized' && activeCategory !== 'inbox' && activeCategory !== 'todo' && activeCategory !== 'spare' && meta.category !== activeCategory) return false;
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
      $('countWip').textContent = files.filter((f) => getMeta(f.id).category === 'wip').length;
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

    function renderTagChip(tag, active) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip' + (active ? ' active' : '') + (tag === PRINT_TAGS.todo ? ' todo-tag' : '') + (tag === PRINT_TAGS.spare ? ' spare-tag' : '');
      chip.textContent = tag;
      chip.dataset.drop = `tag:${tag}`;
      chip.onclick = () => {
        activeTag = activeTag === tag ? null : tag;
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
        if (target.closest('.card, button, input, select, textarea, a, label, .selection-bar, .toolbar-filters, .toolbar-search, .sort-control, .modal-backdrop, .context-menu')) {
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
        + (dupeKind === 'possible' ? ' dupe-possible' : '');
      card.dataset.id = f.id;

      let cardActions = '';
      if (activeCategory === 'todo' && onTodo) {
        cardActions = `<div class="card-actions"><button class="done-btn" data-action="done">Mark printed ✓</button></div>`;
      } else if (activeCategory === 'spare' && onSpare) {
        cardActions = `<div class="card-actions"><button data-action="queue">Print again</button><button data-action="remove-spare">Remove</button></div>`;
      }

      const metaLine = grouped
        ? formatBytes(f.size)
        : `${getDirname(f.path) ? getDirname(f.path) + ' · ' : ''}${formatBytes(f.size)}`;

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
          <div class="card-meta">${metaLine}</div>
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
          const keyed = await dbGet('thumbnails', `${theme}:${oldId}`);
          if (keyed) {
            await dbSet('thumbnails', `${theme}:${newId}`, keyed);
            await dbDelete('thumbnails', `${theme}:${oldId}`);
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
          metadata[id] = { category: '', tags: [] };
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
        alert('Delete is available in the desktop app with a folder selected.');
        return;
      }
      const label = ids.length === 1
        ? files.find((f) => f.id === ids[0])?.name || 'this model'
        : `${ids.length} models`;
      if (!confirm(`Delete ${label}? This removes the STL file(s) from disk.`)) return;

      const errors = [];
      for (const id of ids) {
        try {
          await invoke('delete_stl_file', { root: rootPath, relativePath: id });
          delete metadata[id];
          await dbDelete('thumbnails', id);
          try { await dbDelete('thumbnails', `dark:${id}`); } catch { /* ignore */ }
          try { await dbDelete('thumbnails', `light:${id}`); } catch { /* ignore */ }
          try { await dbDelete('hashes', id); } catch { /* ignore */ }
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
      if (errors.length) alert(`Some files could not be deleted:\n${errors.join('\n')}`);
    }

    async function moveFiles(ids, destFolder) {
      if (!canModifyFiles()) {
        alert('Move is available in the desktop app with a folder selected.');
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
      if (errors.length) alert(`Some files could not be moved:\n${errors.join('\n')}`);
    }

    function selectionSharesParent(ids) {
      if (!ids.length) return false;
      const parent = getDirname(ids[0]);
      return ids.every((id) => getDirname(id) === parent);
    }

    async function createFolderWithItems(ids) {
      if (!canModifyFiles()) {
        alert('Create folder is available in the desktop app with a folder selected.');
        return;
      }
      if (!selectionSharesParent(ids)) {
        alert('Selected models must be in the same folder.');
        return;
      }

      const raw = prompt('Folder name:');
      if (raw === null) return;
      const name = raw.trim();
      if (!name) {
        alert('Folder name is required.');
        return;
      }

      let result;
      try {
        result = await invoke('create_folder_with_items', {
          root: rootPath,
          relativePaths: ids,
          folderName: name,
        });
      } catch (err) {
        alert(typeof err === 'string' ? err : err.message || String(err));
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
      if (errors.length) alert(`Some files could not be moved:\n${errors.join('\n')}`);
    }

    async function promptMoveFolder() {
      const dest = prompt('Move to folder (relative path, empty for root):', '');
      if (dest === null) return;
      return dest.trim().replace(/^\/+|\/+$/g, '').replace(/\\/g, '/');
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
        action: () => {
          const tag = prompt('Tag name:')?.trim().toLowerCase();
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
            action: () => {
              const tag = prompt('Tag name:')?.trim().toLowerCase();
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
        action: () => {
          const tag = prompt('Tag name:')?.trim().toLowerCase();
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
            action: () => {
              const tag = prompt('Tag name:')?.trim().toLowerCase();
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
      $('pickWatchFolderBtn').disabled = !isTauri;
      $('clearWatchFolderBtn').hidden = !path;
      $('clearWatchFolderBtn').disabled = !isTauri;
      if (!isTauri) {
        updateWatchStatusUI(false, 'Folder monitoring requires the desktop app');
      } else if (!path) {
        updateWatchStatusUI(false, 'Monitoring is off');
      }
      renderSidebarSettingsUI();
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
        alert('Choose your main library folder first.');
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
        alert(typeof err === 'string' ? err : 'Could not start folder watch.');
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
        title: 'Choose folder to monitor for new STLs',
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

    async function saveAllSettings() {
      await saveSidebarLayout();
      applySidebarLayout();
      await applyWatchSettings();
      closeSettings();
    }

    function showImportToast(paths, source) {
      const count = paths.length;
      const firstName = String(paths[0] || 'Model').split(/[/\\]/).pop() || 'Model';
      const from3mf = typeof source === 'string' && source.toLowerCase().endsWith('.3mf');
      if (importToastTitle) {
        importToastTitle.textContent = from3mf
          ? '3MF converted'
          : (count > 1 ? 'STLs imported' : 'STL imported');
      }
      if (count === 1) {
        importToastText.textContent = from3mf
          ? `${firstName} converted from ${source}`
          : `${firstName} was added to your library`;
      } else {
        importToastText.textContent = from3mf
          ? `${count} models converted from ${source}`
          : `${count} models were added to your library`;
      }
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

        const count = paths.length;
        const firstName = String(paths[0] || 'Model').split(/[/\\]/).pop() || 'Model';
        const from3mf = typeof source === 'string' && source.toLowerCase().endsWith('.3mf');
        const title = from3mf
          ? (count > 1 ? `${count} models from 3MF` : '3MF converted')
          : (count > 1 ? `${count} STLs imported` : 'STL imported');
        const body = count === 1
          ? (from3mf ? `${firstName} converted from ${source}` : `${firstName} was added to your library`)
          : (from3mf ? `${count} models converted from ${source}` : `${count} models were added to your library`);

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

    async function handleStlImported(payload) {
      const raw = payload?.name || '';
      if (!raw) return;
      queueImportedFile(String(raw).replace(/\\/g, '/'), payload?.source);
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
        alert(`Could not import ${payload?.name || 'file'}: ${payload?.error || 'Unknown error'}`);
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
        alert('Choose a library folder to import opened STLs.');
        return null;
      }
      rootPath = selected;
      rootHandle = null;
      await saveRootPath(rootPath);
      setFolderDisplay(folderLabel(), rootPath);
      emptyState.innerHTML = INITIAL_EMPTY_HTML;
      $('pickFolderBtn2').onclick = pickFolder;
      rescanBtn.disabled = false;
      await scanAndRender();
      await restartWatchIfEnabled();
      return rootPath;
    }

    async function handleOpenWithPaths(paths) {
      const list = [...new Set((paths || []).filter(Boolean))].filter((p) => {
        if (recentOpenKeys.has(p)) return false;
        recentOpenKeys.add(p);
        setTimeout(() => recentOpenKeys.delete(p), 8000);
        return true;
      });
      if (!list.length) return;
      if (handlingOpenPaths) {
        queuedOpenPaths.push(...list);
        return;
      }
      handlingOpenPaths = true;
      try {
        const library = await ensureLibraryForOpen();
        if (!library) return;
        await invoke('import_opened_stls', { paths: list, library });
      } catch (err) {
        console.error(err);
        alert(typeof err === 'string' ? err : (err?.message || 'Could not import opened STL.'));
      } finally {
        handlingOpenPaths = false;
        if (queuedOpenPaths.length) {
          const next = queuedOpenPaths.splice(0, queuedOpenPaths.length);
          await handleOpenWithPaths(next);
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

    // ── Modal detail view ─────────────────────────────────────────────────
    function stopModalAnim() {
      if (modalAnimId) cancelAnimationFrame(modalAnimId);
      modalAnimId = null;
      if (modalRenderer) {
        modalRenderer.dispose();
        modalRenderer = null;
      }
      modalViewport.innerHTML = '';
      modalScene = null;
      modalControls = null;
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

    async function openModal(fileId) {
      const file = files.find((f) => f.id === fileId);
      if (!file) return;

      const token = ++modalLoadToken;
      openFileId = fileId;
      openFolderKey = null;
      openFolderFiles = null;

      const meta = getMeta(fileId);
      modalTitle.textContent = file.name;
      modalCategory.value = meta.category || '';
      renderModalTags(meta.tags);
      updateModalPrintActions(fileId);
      updateModalChrome();
      updateModalNavUi();
      modal.classList.add('open');

      stopModalAnim();

      const w = modalViewport.clientWidth || 800;
      const h = modalViewport.clientHeight || 500;

      modalScene = new THREE.Scene();
      modalScene.background = new THREE.Color(getPreviewBackground());

      const camera = new THREE.PerspectiveCamera(45, w / h, 0.01, 10000);
      modalRenderer = new THREE.WebGLRenderer({ antialias: true });
      modalRenderer.setSize(w, h);
      modalRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      modalViewport.appendChild(modalRenderer.domElement);

      modalScene.add(new THREE.AmbientLight(0xffffff, 0.5));
      const key = new THREE.DirectionalLight(0xffffff, 0.9);
      key.position.set(6, 10, 8);
      modalScene.add(key);
      const fill = new THREE.DirectionalLight(0x6688cc, 0.4);
      fill.position.set(-5, 3, -4);
      modalScene.add(fill);

      modalControls = new OrbitControls(camera, modalRenderer.domElement);
      modalControls.enableDamping = true;

      try {
        const buffer = await loadSTLArrayBuffer(file);
        if (token !== modalLoadToken) return;
        const loader = new STLLoader();
        const geometry = loader.parse(buffer);
        geometry.computeVertexNormals();
        geometry.center();

        const mesh = new THREE.Mesh(
          geometry,
          new THREE.MeshStandardMaterial({ color: 0x6c9eff, metalness: 0.2, roughness: 0.5 })
        );
        modalScene.add(mesh);

        const gridHelper = new THREE.GridHelper(200, 20, 0x2e3344, 0x1e2230);
        modalScene.add(gridHelper);

        const center = fitCamera(camera, mesh);
        modalControls.target.copy(center);

        function animate() {
          if (token !== modalLoadToken) return;
          modalAnimId = requestAnimationFrame(animate);
          modalControls.update();
          modalRenderer.render(modalScene, camera);
        }
        animate();
      } catch (err) {
        if (token !== modalLoadToken) return;
        modalViewport.innerHTML = `<p style="padding:2rem;color:#ffb4b4">Failed to load: ${err.message}</p>`;
      }
    }

    async function openFolderModal(group) {
      const token = ++modalLoadToken;
      openFileId = null;
      openFolderKey = group.key;
      openFolderFiles = group.files;

      modalTitle.textContent = group.label || group.key;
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
        return;
      }
      const onTodo = isTodoItem(fileId);
      const onSpare = isSpareItem(fileId);
      todoBtn.textContent = onTodo ? 'Remove from print queue' : 'Add to print queue';
      spareBtn.textContent = onSpare ? 'Remove from spare list' : 'Add to spare list';
      doneBtn.textContent = 'Mark printed ✓';
      doneBtn.hidden = !onTodo;
    }

    function closeModal() {
      modalLoadToken += 1;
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
        alert(typeof err === 'string' ? err : `Could not open ${label}.`);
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
        alert(typeof err === 'string' ? err : 'Could not open Finder.');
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
        alert(typeof err === 'string' ? err : 'Could not open Finder.');
      }
    }

    function applySidebarCollapsed() {
      document.body.classList.toggle('sidebar-collapsed', sidebarCollapsed);
      const btn = $('sidebarToggle');
      if (btn) {
        btn.setAttribute('aria-pressed', sidebarCollapsed ? 'true' : 'false');
        btn.title = sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar';
        btn.textContent = sidebarCollapsed ? '☰' : '◀';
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

    const sortSelect = $('sortSelect');
    if (sortSelect) {
      sortSelect.value = sortMode;
      sortSelect.addEventListener('change', (e) => setSortMode(e.target.value));
      // Keep marquee / drag from swallowing the native dropdown open.
      sortSelect.addEventListener('mousedown', (e) => e.stopPropagation());
      sortSelect.addEventListener('pointerdown', (e) => e.stopPropagation());
    }

    const searchEl = $('searchInput');
    searchEl?.addEventListener('mousedown', (e) => e.stopPropagation());
    searchEl?.addEventListener('pointerdown', (e) => e.stopPropagation());

    $('sidebarToggle').onclick = toggleSidebarCollapsed;
    $('settingsBtn').onclick = openSettings;
    $('closeSettings').onclick = closeSettings;
    settingsModal.onclick = (e) => { if (e.target === settingsModal) closeSettings(); };
    $('pickWatchFolderBtn').onclick = pickWatchFolder;
    $('clearWatchFolderBtn').onclick = clearWatchFolder;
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

    pickFolderBtn.onclick = pickFolder;
    pickFolderBtn2.onclick = pickFolder;
    rescanBtn.onclick = scanAndRender;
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
        if (!contextMenu.hidden) hideContextMenu();
        else if (settingsModal.classList.contains('open')) closeSettings();
        else if (modal.classList.contains('open')) closeModal();
        else clearSelection();
        return;
      }
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;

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
      const controls = $('windowControls');
      controls.hidden = false;

      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      $('winClose').onclick = () => win.close();
      $('winMinimize').onclick = () => win.minimize();
      $('winMaximize').onclick = () => win.toggleMaximize();

      // Manual drag/maximize: CSS -webkit-app-region:drag swallows dblclick,
      // and data-tauri-drag-region alone was unreliable here.
      const titlebar = $('titlebarMain');
      titlebar?.addEventListener('mousedown', (e) => {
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
          loadBuffer: loadSTLArrayBuffer,
          getBackground: getPreviewBackground,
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
  