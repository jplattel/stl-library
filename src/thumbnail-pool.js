import ThumbnailWorker from './thumbnail-worker.js?worker';

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function drawDataUrl(canvas, dataUrl, size, onDone) {
  const img = new Image();
  img.onload = () => {
    const ctx = canvas.getContext('2d');
    const w = canvas.width > 0 ? canvas.width : size;
    const h = canvas.height > 0 ? canvas.height : size;
    ctx.drawImage(img, 0, 0, w, h);
    canvas.dataset.thumbReady = '1';
    onDone?.();
  };
  img.onerror = () => onDone?.();
  img.src = dataUrl;
}

function setLoading(canvas, visible) {
  const loadingEl = canvas.parentElement?.querySelector('.loading');
  if (loadingEl) loadingEl.hidden = !visible;
}

function isVisibleInViewport(el) {
  const rect = el.getBoundingClientRect();
  return rect.bottom > 0 && rect.top < window.innerHeight
    && rect.right > 0 && rect.left < window.innerWidth;
}

export function createThumbnailPool({ size, loadBuffer, getCached, setCached, getPreviewStyle }) {
  const workerCount = Math.min(4, navigator.hardwareConcurrency || 2);
  const idleWorkers = [];
  const waitQueue = [];
  const canvasById = new Map();
  const pending = new Set();
  const inFlight = new Set();

  let generation = 0;
  let observer = null;
  let currentFileById = new Map();

  function resolvePreviewStyle() {
    const style = typeof getPreviewStyle === 'function' ? getPreviewStyle() : getPreviewStyle;
    return style ?? { background: 0x0b0d14 };
  }

  function finishJob(id) {
    pending.delete(id);
    inFlight.delete(id);
  }

  function ensureObserver() {
    if (observer) return;
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const observeEl = entry.target;
          const canvas = observeEl.matches?.('canvas')
            ? observeEl
            : observeEl.querySelector?.('canvas[data-thumb-id]') || observeEl.querySelector?.('canvas');
          const id = canvas?.dataset.thumbId || observeEl.dataset.id;
          if (!id) continue;
          const file = currentFileById.get(id);
          if (file && canvas) {
            schedule(id, file, canvas, 'high');
            observer.unobserve(observeEl);
          }
        }
      },
      { root: null, rootMargin: '300px 0px', threshold: 0.01 },
    );
  }

  async function applyCached(id, canvas, force = false) {
    if (force) {
      delete canvas.dataset.thumbReady;
    } else if (canvas.dataset.thumbReady === '1') {
      setLoading(canvas, false);
      return true;
    }
    try {
      const cached = await getCached(id);
      if (!cached) return false;
      await new Promise((resolve) => {
        drawDataUrl(canvas, cached, size, resolve);
      });
      setLoading(canvas, false);
      return true;
    } catch {
      return false;
    }
  }

  function findCanvasTarget(gridEl, fileId) {
    const card = gridEl.querySelector(`[data-id="${CSS.escape(fileId)}"]`);
    if (card) {
      const canvas = card.querySelector('canvas');
      if (canvas) return { canvas, observeEl: card };
    }
    const canvas = gridEl.querySelector(`canvas[data-thumb-id="${CSS.escape(fileId)}"]`);
    if (canvas) {
      const observeEl = canvas.closest('.folder-mini-preview, .folder-card')
        || canvas.parentElement
        || canvas;
      return { canvas, observeEl };
    }
    return null;
  }

  function collectThumbItems(gridEl, files) {
    currentFileById = new Map(files.map((f) => [f.id, f]));
    ensureObserver();

    const items = [];
    for (const file of files) {
      const target = findCanvasTarget(gridEl, file.id);
      if (!target) continue;
      canvasById.set(file.id, target.canvas);
      items.push({
        file,
        canvas: target.canvas,
        observeEl: target.observeEl,
        visible: isVisibleInViewport(target.observeEl),
      });
    }
    // Paint visible cards first so view switches feel responsive.
    items.sort((a, b) => Number(b.visible) - Number(a.visible));
    return items;
  }

  function scheduleOrObserve(item) {
    if (item.visible) schedule(item.file.id, item.file, item.canvas, 'high');
    else observer.observe(item.observeEl);
  }

  async function registerCards(gridEl, files) {
    const items = collectThumbItems(gridEl, files);
    const concurrency = Math.min(10, Math.max(1, items.length));
    let cursor = 0;
    async function worker() {
      while (cursor < items.length) {
        const item = items[cursor++];
        if (await applyCached(item.file.id, item.canvas)) continue;
        scheduleOrObserve(item);
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  function handleWorkerMessage(worker, event) {
    idleWorkers.push(worker);
    const { type, id, gen, blob, message } = event.data;

    const canvas = canvasById.get(id);

    if (gen !== generation) {
      finishJob(id);
      pump();
      return;
    }

    if (type === 'error') {
      console.warn('Thumbnail failed:', id, message);
      if (canvas?.parentElement) {
        canvas.parentElement.innerHTML = '<span class="placeholder">⚠</span>';
      }
      setLoading(canvas, false);
    } else if (type === 'done' && canvas) {
      blobToDataUrl(blob).then(async (dataUrl) => {
        if (gen !== generation) return;
        await setCached(id, dataUrl);
        drawDataUrl(canvas, dataUrl, size, () => setLoading(canvas, false));
      }).catch((err) => {
        console.warn('Thumbnail cache failed:', id, err);
        setLoading(canvas, false);
      });
    }

    finishJob(id);
    pump();
  }

  for (let i = 0; i < workerCount; i++) {
    const worker = new ThumbnailWorker();
    worker.onmessage = (event) => handleWorkerMessage(worker, event);
    idleWorkers.push(worker);
  }

  function pump() {
    while (idleWorkers.length && waitQueue.length) {
      const job = waitQueue.shift();
      if (job.gen !== generation) continue;
      if (!canvasById.has(job.id)) continue;

      inFlight.add(job.id);
      const worker = idleWorkers.pop();
      worker.postMessage(
        {
          type: 'render',
          id: job.id,
          buffer: job.buffer,
          size,
          gen: job.gen,
          style: resolvePreviewStyle(),
          doubleSide: /\.3mf$/i.test(job.fileName || ''),
        },
        [job.buffer],
      );
    }
  }

  async function runJob(id, file, canvas, priority) {
    const gen = generation;

    if (canvas.dataset.thumbReady === '1') {
      setLoading(canvas, false);
      finishJob(id);
      return;
    }

    if (await applyCached(id, canvas)) {
      finishJob(id);
      return;
    }

    if (gen !== generation) {
      finishJob(id);
      return;
    }

    setLoading(canvas, true);

    try {
      const buffer = await loadBuffer(file);
      if (gen !== generation) {
        finishJob(id);
        return;
      }

      const job = {
        id,
        buffer,
        gen,
        fileName: file?.name || file?.path || id,
      };
      if (priority === 'high') {
        waitQueue.unshift(job);
      } else {
        waitQueue.push(job);
      }
      pump();
    } catch (err) {
      console.warn('Thumbnail load failed:', id, err);
      if (canvas.parentElement) {
        canvas.parentElement.innerHTML = '<span class="placeholder">⚠</span>';
      }
      setLoading(canvas, false);
      finishJob(id);
    }
  }

  function schedule(id, file, canvas, priority = 'normal') {
    canvasById.set(id, canvas);
    if (pending.has(id)) {
      // Job already running — keep the newer canvas so the result paints here.
      setLoading(canvas, true);
      return;
    }
    if (canvas.dataset.thumbReady === '1') {
      setLoading(canvas, false);
      return;
    }
    pending.add(id);
    runJob(id, file, canvas, priority);
  }

  function scheduleBackground(fileById) {
    const gen = generation;
    const run = async () => {
      if (gen !== generation) return;
      let prefetched = 0;
      const limit = 12;

      for (const [id, file] of fileById) {
        if (prefetched >= limit || gen !== generation) break;
        if (pending.has(id)) continue;

        const canvas = canvasById.get(id);
        if (!canvas || canvas.dataset.thumbReady === '1') continue;

        const cached = await getCached(id);
        if (cached) {
          await applyCached(id, canvas);
          continue;
        }
        if (gen !== generation) break;

        schedule(id, file, canvas, 'low');
        prefetched++;
      }
    };

    if ('requestIdleCallback' in window) {
      requestIdleCallback(() => run(), { timeout: 8000 });
    } else {
      setTimeout(run, 800);
    }
  }

  function reset() {
    generation++;
    waitQueue.length = 0;
    pending.clear();
    inFlight.clear();
    observer?.disconnect();
    observer = null;
  }

  function refresh(gridEl, files) {
    registerCards(gridEl, files);
    scheduleBackground(currentFileById);
  }

  async function refreshForTheme(gridEl, files) {
    reset();
    const gen = generation;
    const items = collectThumbItems(gridEl, files);
    const batchSize = 6;

    for (let i = 0; i < items.length; i += batchSize) {
      if (gen !== generation) return;
      await Promise.all(items.slice(i, i + batchSize).map(async (item) => {
        if (gen !== generation) return;
        if (await applyCached(item.file.id, item.canvas, true)) return;
        if (gen !== generation) return;
        scheduleOrObserve(item);
      }));
      if (i + batchSize < items.length) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }

    if (gen !== generation) return;
    scheduleBackground(currentFileById);
  }

  function observeNew(gridEl, files) {
    registerCards(gridEl, files);
  }

  return { reset, refresh, refreshForTheme, observeNew, schedule };
}
