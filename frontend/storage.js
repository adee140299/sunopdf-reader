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

  /* ---- OCR Cache v2 (invalidates old hard-thresholded Hindi OCR caches automatically!) ---- */
  async function getOcrCache(pdfId, pageNum, lang) {
    if (!pdfId) return null;
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_OCR, 'readonly');
        const req = tx.objectStore(STORE_OCR).get(`${pdfId}::${pageNum}::${lang}::hq2`);
        req.onsuccess = () => resolve(req.result ? req.result.data : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function saveOcrCache(pdfId, pageNum, lang, data) {
    if (!pdfId || !data) return;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_OCR, 'readwrite');
        tx.objectStore(STORE_OCR).put({
          key: `${pdfId}::${pageNum}::${lang}::hq2`,
          pdfId,
          pageNum,
          lang,
          data,
          savedAt: Date.now()
        });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {}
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

  function makeSafeFileName(id, name) {
    const clean = (name || 'document.pdf')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_');
    const finalName = clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
    return `${id}__${finalName}`;
  }

  function parseCloudObjectName(objectName) {
    const idx = objectName.indexOf('__');
    if (idx > 0) {
      return {
        id: objectName.slice(0, idx),
        title: objectName.slice(idx + 2).replace(/\.pdf$/i, '').replace(/_/g, ' ')
      };
    }
    return {
      id: `cloud_${objectName}`,
      title: objectName.replace(/\.pdf$/i, '').replace(/_/g, ' ')
    };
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

  /* ---- Optional Supabase Cloud Storage (REST API, 1 GB Free, No Card) ---- */
  function supabaseHeaders(settings, extra) {
    return Object.assign(
      {
        apikey: settings.supabaseAnonKey,
        Authorization: `Bearer ${settings.supabaseAnonKey}`
      },
      extra || {}
    );
  }

  async function uploadCloudPdf(meta, arrayBuffer) {
    const settings = window.SunoConfig.getSettings();
    if (!window.SunoConfig.isCloudConfigured(settings)) {
      throw new Error('Cloud storage (Supabase) is not configured yet. Add URL & Key in Settings.');
    }

    const cloudPath = meta.cloudPath || makeSafeFileName(meta.id, meta.title || meta.fileName);
    const url = `${settings.supabaseUrl}/storage/v1/object/${encodeURIComponent(settings.supabaseBucket)}/${encodeURIComponent(cloudPath)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: supabaseHeaders(settings, {
        'Content-Type': 'application/pdf',
        'x-upsert': 'true'
      }),
      body: arrayBuffer
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Cloud upload failed (${res.status}): ${errText}`);
    }

    return { cloudPath };
  }

  async function listCloudPdfs() {
    const settings = window.SunoConfig.getSettings();
    if (!window.SunoConfig.isCloudConfigured(settings)) {
      return [];
    }

    const url = `${settings.supabaseUrl}/storage/v1/object/list/${encodeURIComponent(settings.supabaseBucket)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: supabaseHeaders(settings, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        prefix: '',
        limit: 200,
        offset: 0,
        sortBy: { column: 'created_at', order: 'desc' }
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Cloud list failed (${res.status}): ${errText}`);
    }

    const files = await res.json();
    return (files || [])
      .filter((f) => f && f.name && f.name.toLowerCase().endsWith('.pdf'))
      .map((f) => {
        const parsed = parseCloudObjectName(f.name);
        return {
          id: parsed.id,
          title: parsed.title,
          fileName: f.name,
          cloudPath: f.name,
          folder: 'Cloud',
          size: (f.metadata && f.metadata.size) || 0,
          addedAt: f.created_at ? new Date(f.created_at).getTime() : Date.now(),
          storedInCloud: true,
          storedOnDevice: false
        };
      });
  }

  async function downloadCloudPdfBuffer(cloudPath) {
    const settings = window.SunoConfig.getSettings();
    if (!window.SunoConfig.isCloudConfigured(settings)) {
      throw new Error('Cloud storage is not configured.');
    }
    const url = `${settings.supabaseUrl}/storage/v1/object/${encodeURIComponent(settings.supabaseBucket)}/${encodeURIComponent(cloudPath)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: supabaseHeaders(settings)
    });
    if (!res.ok) {
      throw new Error(`Cloud download failed (${res.status})`);
    }
    return res.arrayBuffer();
  }

  async function deleteCloudPdf(cloudPath) {
    const settings = window.SunoConfig.getSettings();
    if (!window.SunoConfig.isCloudConfigured(settings)) return false;

    const url = `${settings.supabaseUrl}/storage/v1/object/${encodeURIComponent(settings.supabaseBucket)}`;
    const res = await fetch(url, {
      method: 'DELETE',
      headers: supabaseHeaders(settings, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: [cloudPath] })
    });
    return res.ok;
  }

  /* ---- Unified Merged Library ---- */
  async function getCombinedLibrary() {
    const deviceItems = await listDevicePdfs();
    const map = new Map();
    deviceItems.forEach((item) => map.set(item.id, Object.assign({}, item, { storedInCloud: Boolean(item.cloudPath) })));

    let cloudError = null;
    if (window.SunoConfig.isCloudConfigured()) {
      try {
        const cloudItems = await listCloudPdfs();
        cloudItems.forEach((ci) => {
          if (map.has(ci.id)) {
            const existing = map.get(ci.id);
            existing.storedInCloud = true;
            existing.cloudPath = ci.cloudPath;
          } else {
            map.set(ci.id, ci);
          }
        });
      } catch (err) {
        cloudError = err.message;
      }
    }

    const items = Array.from(map.values()).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return { items, cloudError };
  }

  async function savePdf(file, options) {
    const opts = Object.assign({ destination: 'device', folder: 'General', title: '' }, options || {});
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

    if (opts.destination === 'cloud' || opts.destination === 'both') {
      const { cloudPath } = await uploadCloudPdf(meta, arrayBuffer.slice(0));
      meta.cloudPath = cloudPath;
      meta.storedInCloud = true;
    }

    if (opts.destination === 'device' || opts.destination === 'both') {
      await saveDevicePdf(meta, arrayBuffer.slice(0));
      meta.storedOnDevice = true;
    }

    return meta;
  }

  async function loadPdfBuffer(item) {
    if (item.storedOnDevice) {
      const localBuf = await getDevicePdfBuffer(item.id);
      if (localBuf) return localBuf;
    }
    if (item.cloudPath) {
      const cloudBuf = await downloadCloudPdfBuffer(item.cloudPath);
      return cloudBuf;
    }
    throw new Error('PDF file not found on device or cloud.');
  }

  async function deletePdf(item) {
    if (item.storedOnDevice) {
      await deleteDevicePdf(item.id);
    }
    await clearOcrCacheForPdf(item.id);
    if (item.storedInCloud && item.cloudPath) {
      try {
        await deleteCloudPdf(item.cloudPath);
      } catch (e) {
        console.warn('Cloud delete warning:', e);
      }
    }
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
    uploadCloudPdf,
    downloadCloudPdfBuffer,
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
