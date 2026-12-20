/**
 * SunoPDF — Hybrid PDF Storage Manager
 * 1) Device Storage (IndexedDB): 100% Free, Offline, stores full PDF binary on phone/laptop.
 * 2) Cloud Storage (Supabase Storage REST API): 1 GB Free, NO credit card required.
 */
(function (window) {
  'use strict';

  const DB_NAME = 'SunoPDF_DB';
  const DB_VERSION = 2;
  const STORE_PDFS = 'pdfs';
  const STORE_OCR = 'ocr_cache';
  const PROGRESS_KEY = 'sunopdf_progress_v1';

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_PDFS)) {
          const store = db.createObjectStore(STORE_PDFS, { keyPath: 'id' });
          store.createIndex('folder', 'folder', { unique: false });
          store.createIndex('addedAt', 'addedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_OCR)) {
          const ocrStore = db.createObjectStore(STORE_OCR, { keyPath: 'key' });
          ocrStore.createIndex('pdfId', 'pdfId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function getOcrCacheKey(pdfId, pageNum, lang, mode) {
    const version = mode === 'handwriting'
      ? 'handwriting-hq1'
      : mode === 'mathpix' ? 'mathpix-v1' : 'hq2';
    return `${pdfId}::${pageNum}::${lang}::${version}`;
  }

  /* ---- OCR Cache v2; handwriting results are stored separately from print OCR ---- */
  async function getOcrCache(pdfId, pageNum, lang, mode = 'print') {
    if (!pdfId) return null;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_OCR, 'readonly');
        const req = tx.objectStore(STORE_OCR).get(getOcrCacheKey(pdfId, pageNum, lang, mode));
        req.onsuccess = () => resolve(req.result ? req.result.data : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function saveOcrCache(pdfId, pageNum, lang, data, mode = 'print') {
    if (!pdfId || !data) return false;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_OCR, 'readwrite');
        tx.objectStore(STORE_OCR).put({
          key: getOcrCacheKey(pdfId, pageNum, lang, mode),
          pdfId,
          pageNum,
          lang,
          mode,
          data,
          savedAt: Date.now()
        });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      });
    } catch (e) {
      console.warn('OCR result could not be saved to device storage:', e);
      return false;
    }
  }

  async function clearOcrCacheForPdf(pdfId) {
    if (!pdfId) return;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_OCR, 'readwrite');
        const store = tx.objectStore(STORE_OCR);
        const index = store.index('pdfId');
        const req = index.getAllKeys(pdfId);
        req.onsuccess = () => {
          (req.result || []).forEach((k) => store.delete(k));
          resolve(true);
        };
        req.onerror = () => resolve(false);
      });
    } catch (e) {}
  }

  /* ---- Reading Progress & Bookmarks (lightweight localStorage) ---- */
  function getAllProgress() {
    try {
      return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
    } catch (e) {
      return {};
    }
  }

  function getProgress(pdfId) {
    const all = getAllProgress();
    return all[pdfId] || { page: 1, sentence: 0, totalPages: 0, bookmarks: [], updatedAt: 0 };
  }

  function saveProgress(pdfId, partial) {
    if (!pdfId) return;
    const all = getAllProgress();
    all[pdfId] = Object.assign({}, getProgress(pdfId), partial, { updatedAt: Date.now() });
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
    } catch (e) {
      console.warn('Could not save progress:', e);
    }
  }

  function toggleBookmark(pdfId, page, sentence, label) {
    const prog = getProgress(pdfId);
    const bookmarks = Array.isArray(prog.bookmarks) ? [...prog.bookmarks] : [];
    const existingIdx = bookmarks.findIndex((b) => b.page === page);
    let added = false;
    if (existingIdx >= 0) {
      bookmarks.splice(existingIdx, 1);
    } else {
      bookmarks.push({
        page,
        sentence: sentence || 0,
        label: (label || `Page ${page}`).slice(0, 60),
        createdAt: Date.now()
      });
      bookmarks.sort((a, b) => a.page - b.page);
      added = true;
    }
    saveProgress(pdfId, { bookmarks });
    return { added, bookmarks };
  }

  /* ---- Device IndexedDB Operations ---- */
  async function saveDevicePdf(meta, arrayBuffer) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readwrite');
      const store = tx.objectStore(STORE_PDFS);
      const record = Object.assign({}, meta, {
        data: arrayBuffer,
        size: arrayBuffer.byteLength,
        storedOnDevice: true
      });
      const req = store.put(record);
      req.onsuccess = () => resolve(record);
      req.onerror = () => reject(req.error);
    });
  }

  async function listDevicePdfs() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readonly');
      const store = tx.objectStore(STORE_PDFS);
      const req = store.getAll();
      req.onsuccess = () => {
        // Strip binary data when listing for snappy UI
        const items = (req.result || []).map((r) => {
          const copy = Object.assign({}, r);
          delete copy.data;
          copy.storedOnDevice = true;
          return copy;
        });
        items.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function getDevicePdfBuffer(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readonly');
      const req = tx.objectStore(STORE_PDFS).get(id);
      req.onsuccess = () => resolve(req.result ? req.result.data : null);
      req.onerror = () => reject(req.error);
    });
  }

  async function getDevicePdfMeta(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readonly');
      const req = tx.objectStore(STORE_PDFS).get(id);
      req.onsuccess = () => {
        if (!req.result) return resolve(null);
        const copy = Object.assign({}, req.result);
        delete copy.data;
        resolve(copy);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function updateDevicePdfMeta(id, partial) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readwrite');
      const store = tx.objectStore(STORE_PDFS);
      const req = store.get(id);
      req.onsuccess = () => {
        if (!req.result) return resolve(null);
        const updated = Object.assign({}, req.result, partial);
        const putReq = store.put(updated);
        putReq.onsuccess = () => resolve(updated);
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteDevicePdf(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PDFS, 'readwrite');
      const req = tx.objectStore(STORE_PDFS).delete(id);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  async function getDeviceStorageBytes() {
    const list = await listDevicePdfs();
    return list.reduce((acc, item) => acc + (Number(item.size) || 0), 0);
  }

  /* ---- Local Device Library ---- */
  async function getCombinedLibrary() {
    const deviceItems = await listDevicePdfs();
    const items = deviceItems.map((item) => Object.assign({}, item, {
      cloudPath: '',
      storedInCloud: false,
      storedOnDevice: true
    }));
    return { items, cloudError: null };
  }

  async function savePdf(file, options) {
    const opts = Object.assign({ destination: 'device', folder: 'General', title: '' }, options || {});
    if (opts.destination !== 'device') {
      throw new Error('Cloud PDF storage is disabled. Choose Device to save this PDF locally.');
    }

    const arrayBuffer = await file.arrayBuffer();
    const id = `pdf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const title = (opts.title || file.name.replace(/\.pdf$/i, '')).trim() || 'Untitled PDF';

    let coverDataUrl = '';
    if (window.SunoPDFEngine && typeof window.SunoPDFEngine.generateCoverThumbnail === 'function') {
      coverDataUrl = await window.SunoPDFEngine.generateCoverThumbnail(arrayBuffer, 200);
    }

    const meta = {
      id,
      title,
      fileName: file.name,
      folder: opts.folder || 'General',
      size: arrayBuffer.byteLength,
      addedAt: Date.now(),
      cloudPath: '',
      coverDataUrl,
      storedOnDevice: false,
      storedInCloud: false
    };

    return saveDevicePdf(meta, arrayBuffer.slice(0));
  }

  async function loadPdfBuffer(item) {
    if (item.storedOnDevice) {
      const localBuf = await getDevicePdfBuffer(item.id);
      if (localBuf) return localBuf;
    }
    throw new Error('PDF is not available on this device. Cloud sync is currently disabled.');
  }

  async function deletePdf(item) {
    if (item.storedOnDevice) {
      await deleteDevicePdf(item.id);
    }
    await clearOcrCacheForPdf(item.id);
  }

  function formatBytes(bytes) {
    const num = Number(bytes) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  }

  window.SunoStorage = {
    savePdf,
    loadPdfBuffer,
    deletePdf,
    saveDevicePdf,
    getDevicePdfBuffer,
    getDevicePdfMeta,
    updateDevicePdfMeta,
    getCombinedLibrary,
    getDeviceStorageBytes,
    getProgress,
    saveProgress,
    toggleBookmark,
    getOcrCache,
    saveOcrCache,
    clearOcrCacheForPdf,
    formatBytes
  };
})(window);
