/**
 * SunoPDF — Main App Controller
 * Connects Library, Hybrid Storage (Device + Cloud), PDF Reader, Dual TTS Engine & Settings.
 */
(function () {
  'use strict';

  const SPEED_STEPS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const ESTIMATED_WORDS_PER_MINUTE = 155;
  const READING_TIME_AUTO_HIDE_MS = 7000;
  const MATHPIX_CONSENT_MESSAGE =
    'SunoPDF will send only the image of this page to Mathpix for handwriting and math OCR. ' +
    'The page may contain private information and the provider may charge for use. ' +
    'The full PDF will not be sent. Continue?';

  const DEMO_DOC = {
    id: 'demo_bilingual_v1',
    title: 'Demo — Hindi & English Guide',
    folder: 'Demo',
    isDemo: true,
    pages: [
      [
        'Welcome to SunoPDF, your free Microsoft Edge-style Read Aloud PDF Reader.',
        'नमस्ते! सुनो पीडीएफ में आपका स्वागत है। यह ऐप आपकी हिंदी और इंग्लिश पीडीएफ को बिल्कुल इंसानों जैसी नैचुरल आवाज़ में पढ़कर सुना सकता है।',
        'Notice how Auto-Detect automatically switched from English to Hindi and back to English smoothly.',
        'जब आप Natural Voice मोड का इस्तेमाल करते हैं, तो यह मोबाइल की स्क्रीन बंद या लॉक होने पर भी लगातार चलता रहता है।',
        'Tap any sentence to jump straight to that line, or switch to Device Voice for instant offline reading.'
      ],
      [
        'Page 2 demonstrates multi-page reading, bookmarks, and auto-resume.',
        'आप इस ऐप में अपनी सभी पढ़ाई की पीडीएफ, किताबें और नोट्स सीधे फोन या फ्री क्लाउड स्टोरेज में सेव कर सकते हैं।',
        'Try changing the speed from 0.75x to 2.0x, or set a sleep timer before going to bed!',
        'धन्यवाद! अब आप Library टैब में जाकर अपनी खुद की PDF अपलोड करके टेस्ट कर सकते हैं।'
      ]
    ]
  };

  const state = {
    view: 'library',
    library: [],
    selectedFolder: 'all',
    searchQuery: '',
    librarySort: 'recent',
    uploadDest: 'device',
    activePdf: null,
    numPages: 0,
    defaultAspect: 1.414,
    currentPage: 1,
    currentPageData: null,
    currentSentences: [],
    activeSentenceIndex: 0,
    activeWordIndex: 0,
    averageWordsPerPage: 0,
    chapters: [],
    lockSubtitle: '',
    focusZoom: 1,
    focusPdfZoom: 1,
    readingTimeHideTimer: null,
    pagesData: new Map(),      // pageNum -> pageData
    renderedPages: new Set(),  // pageNums whose PDF canvas is rendered
    isOcrRunning: false,
    isScannedBook: false,
    batchScanToken: 0,
    focusMode: false,
    autoHideTimer: null,
    renderObserver: null,
    scrollSpyObserver: null,
    textObserver: null
  };

  /* ---- Utilities ---- */
  function $(id) {
    return document.getElementById(id);
  }

  function getReaderViewMode() {
    const settings = window.SunoConfig.getSettings();
    return window.innerWidth <= 768
      ? (settings.mobileReaderViewMode || 'text')
      : (settings.readerViewMode || 'pdf');
  }

  function saveReaderViewMode(mode) {
    const setting = window.innerWidth <= 768 ? 'mobileReaderViewMode' : 'readerViewMode';
    window.SunoConfig.saveSettings({ [setting]: mode });
  }

  function isMobilePageFlipEnabled() {
    return state.focusMode &&
      window.innerWidth <= 768 &&
      window.SunoConfig.getSettings().mobilePageTurnMode !== 'vertical';
  }

  function showToast(msg, duration = 2800) {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, duration);
  }

  function openModal(id) {
    $(id).classList.add('open');
  }

  function closeModal(id) {
    $(id).classList.remove('open');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---- Theme ---- */
  function applyTheme(theme) {
    document.body.classList.toggle('theme-light', theme === 'light');
    $('themeToggleBtn').textContent = theme === 'light' ? '☀️' : '🌙';
  }

  /* ---- Focus / Full-PDF Mode & Auto-Hide Timer ---- */
  function clearAutoHideTimer() {
    if (state.autoHideTimer) {
      clearTimeout(state.autoHideTimer);
      state.autoHideTimer = null;
    }
  }

  function clearReadingTimeHideTimer() {
    if (state.readingTimeHideTimer) {
      clearTimeout(state.readingTimeHideTimer);
      state.readingTimeHideTimer = null;
    }
  }

  function setReadingTimePanelHidden(hidden) {
    document.body.classList.toggle('reading-time-hidden', Boolean(hidden));
  }

  function scheduleReadingTimePanelHide() {
    clearReadingTimeHideTimer();
    if (!state.focusMode || window.innerWidth > 768) return;
    state.readingTimeHideTimer = setTimeout(() => {
      setReadingTimePanelHidden(true);
      state.readingTimeHideTimer = null;
    }, READING_TIME_AUTO_HIDE_MS);
  }

  function applyFocusFontScale() {
    const mobileFocus = state.focusMode && window.innerWidth <= 768;
    const isDemo = Boolean(state.activePdf && state.activePdf.isDemo);
    const viewMode = isDemo ? 'text' : getReaderViewMode();
    const isTextView = viewMode === 'text';
    const scale = mobileFocus && isTextView ? state.focusZoom : 1;
    $('readerFontScale').textContent = `${Math.round(scale * 100)}%`;
    $('focusReaderModeToggle').textContent = isTextView ? 'PDF' : 'Text';
    $('focusReaderModeToggle').setAttribute(
      'aria-label',
      isTextView ? 'Switch to original PDF view' : 'Switch to reflowed text view'
    );
    $('focusReaderModeToggle').style.display = isDemo ? 'none' : '';
    $('focusReaderTools').style.display = mobileFocus ? 'inline-flex' : 'none';
    $('focusFontControls').style.display = mobileFocus && isTextView ? 'inline-flex' : 'none';
    $('focusPdfZoomControls').style.display = mobileFocus && !isTextView && !isDemo ? 'inline-flex' : 'none';
    $('readerPdfZoomScale').textContent = `${Math.round(state.focusPdfZoom * 100)}%`;
    $('readerPdfZoomDownBtn').disabled = state.focusPdfZoom <= 1;
    $('readerPdfZoomUpBtn').disabled = state.focusPdfZoom >= 2.5;
    document.body.classList.toggle(
      'pdf-zoomed',
      mobileFocus && !isTextView && !isDemo && state.focusPdfZoom > 1
    );
    const horizontalPageTurn = isMobilePageFlipEnabled();
    document.body.classList.toggle('mobile-page-turn-horizontal', horizontalPageTurn);
    const zoomedPdf = mobileFocus && !isTextView && !isDemo && state.focusPdfZoom > 1;
    document.querySelectorAll('.pdf-page-card').forEach((card) => {
      if (zoomedPdf && horizontalPageTurn) {
        const zoomedWidth = `${Math.ceil(window.innerWidth * state.focusPdfZoom)}px`;
        card.style.flexBasis = zoomedWidth;
        card.style.width = zoomedWidth;
        card.style.maxWidth = zoomedWidth;
      } else {
        card.style.flexBasis = '';
        card.style.width = '';
        card.style.maxWidth = '';
      }
    });
    $('pageTurnModeBtn').textContent = horizontalPageTurn ? '↔' : '↕';
    $('pageTurnModeBtn').setAttribute(
      'aria-label',
      horizontalPageTurn ? 'Switch to vertical scrolling' : 'Switch to horizontal page turning'
    );
    $('pageTurnModeBtn').title = horizontalPageTurn
      ? 'Switch to vertical scrolling'
      : 'Switch to horizontal page turning';
    $('readerFontDownBtn').title = 'Decrease reading font size';
    $('readerFontUpBtn').title = 'Increase reading font size';

    document.querySelectorAll('.pdf-page-stage').forEach((stage) => {
      stage.style.zoom = mobileFocus && !isTextView ? String(state.focusPdfZoom) : '';
    });

    const textContainer = $('readerTextContainer');
    textContainer.style.fontSize = mobileFocus && isTextView
      ? `${1.03 * scale}rem`
      : '';
  }

  function changeFocusFontScale(delta) {
    const isDemo = Boolean(state.activePdf && state.activePdf.isDemo);
    if (!isDemo && getReaderViewMode() !== 'text') {
      return;
    }
    state.focusZoom = Math.max(0.8, Math.min(1.6, Math.round((state.focusZoom + delta) * 100) / 100));
    applyFocusFontScale();
  }

  function changeFocusPdfZoom(delta) {
    if (!state.focusMode || window.innerWidth > 768 || getReaderViewMode() !== 'pdf') return;
    state.focusPdfZoom = Math.max(1, Math.min(2.5, Math.round((state.focusPdfZoom + delta) * 100) / 100));
    applyFocusFontScale();
    requestAnimationFrame(() => scrollToPage(state.currentPage, 'auto'));
  }

  function setFocusMode(enabled, hideReadingTime = false) {
    const prev = state.focusMode;
    state.focusMode = Boolean(enabled);
    document.body.classList.toggle('focus-mode', state.focusMode);
    const icon = $('focusToggleIcon');
    const label = $('focusToggleLabel');
    if (icon) icon.textContent = state.focusMode ? '⌃' : '⛶';
    if (label) {
      label.textContent = state.focusMode
        ? 'Controls'
        : getReaderViewMode() === 'text' ? 'Full Reader' : 'Full PDF';
    }
    syncReaderViewModeUI();
    clearReadingTimeHideTimer();
    // Always keep the Time Remaining box closed by default; open only when user taps "Time left"
    setReadingTimePanelHidden(true);
    if (prev !== state.focusMode && state.activePdf && state.view === 'reader') {
      if (window.innerWidth <= 768 && getReaderViewMode() === 'pdf' && !state.activePdf.isDemo) {
        const pagesToRerender = [...state.renderedPages];
        state.renderedPages.clear();
        pagesToRerender.forEach((pageNum) => ensurePdfPageRendered(pageNum));
      }
      requestAnimationFrame(() => scrollToPage(state.currentPage, 'auto'));
    }
  }

  function scheduleAutoHideControls() {
    clearAutoHideTimer();
    const sec = Number(window.SunoConfig.getSettings().autoHideControlsSec);
    if (!sec || sec <= 0) return;
    if (state.view !== 'reader' || !state.activePdf) return;
    const ttsState = window.SunoTTS.getState();
    if (!ttsState.isPlaying || ttsState.isPaused) return;
    if (state.focusMode) return;

    state.autoHideTimer = setTimeout(() => {
      const nowState = window.SunoTTS.getState();
      if (state.view === 'reader' && state.activePdf && nowState.isPlaying && !nowState.isPaused) {
        setFocusMode(true, true);
      }
    }, sec * 1000);
  }

  function updateFocusFabVisibility() {
    const show = state.view === 'reader' && Boolean(state.activePdf);
    document.body.classList.toggle('reader-is-active', show);
    $('focusToggleFab').classList.toggle('visible', show);
    if (!show) {
      clearAutoHideTimer();
      setFocusMode(false);
    }
  }

  /* ---- Navigation ---- */
  function switchView(viewName) {
    state.view = viewName;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    $(`view-${viewName}`).classList.add('active');

    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    const showPlayer = viewName === 'reader' && Boolean(state.activePdf);
    $('playerBar').classList.toggle('visible', showPlayer);
    $('mainContent').classList.toggle('with-player', showPlayer);
    updateFocusFabVisibility();

    if (viewName === 'library') {
      refreshLibrary();
    } else if (viewName === 'reader') {
      scheduleAutoHideControls();
    }
  }

  /* ---- Library ---- */
  async function refreshLibrary() {
    try {
      const { items } = await window.SunoStorage.getCombinedLibrary();
      state.library = items;

      const deviceBytes = await window.SunoStorage.getDeviceStorageBytes();
      $('statCount').textContent = items.length;
      $('statSize').textContent = window.SunoStorage.formatBytes(deviceBytes);
      $('statCloud').textContent = 'Local only';

      renderFolderChips();
      renderPdfList();
    } catch (err) {
      console.error('Library load failed:', err);
      showToast('Failed to load library.');
    }
  }

  function renderFolderChips() {
    const folders = Array.from(new Set(state.library.map((i) => i.folder || 'General'))).sort();
    const row = $('folderChips');
    row.innerHTML = '';

    const allBtn = document.createElement('button');
    allBtn.className = `chip ${state.selectedFolder === 'all' ? 'active' : ''}`;
    allBtn.textContent = 'All';
    allBtn.onclick = () => {
      state.selectedFolder = 'all';
      renderFolderChips();
      renderPdfList();
    };
    row.appendChild(allBtn);

    folders.forEach((folder) => {
      const btn = document.createElement('button');
      btn.className = `chip ${state.selectedFolder === folder ? 'active' : ''}`;
      btn.textContent = folder;
      btn.onclick = () => {
        state.selectedFolder = folder;
        renderFolderChips();
        renderPdfList();
      };
      row.appendChild(btn);
    });
  }

  function renderPdfList() {
    const listEl = $('pdfList');
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.library.filter((item) => {
      if (state.selectedFolder !== 'all' && (item.folder || 'General') !== state.selectedFolder) {
        return false;
      }
      if (q) {
        return (
          (item.title || '').toLowerCase().includes(q) ||
          (item.folder || '').toLowerCase().includes(q)
        );
      }
      return true;
    });

    const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
    const progressById = new Map();
    if (state.librarySort === 'progress') {
      filtered.forEach((item) => {
        const progress = window.SunoStorage.getProgress(item.id);
        const totalPages = Number(progress.totalPages) || 0;
        progressById.set(item.id, totalPages > 0 ? Math.min(1, (Number(progress.page) || 0) / totalPages) : 0);
      });
    }

    filtered.sort((a, b) => {
      if (state.librarySort === 'title') {
        return collator.compare(a.title || '', b.title || '') || (b.addedAt || 0) - (a.addedAt || 0);
      }
      if (state.librarySort === 'progress') {
        return progressById.get(b.id) - progressById.get(a.id) || (b.addedAt || 0) - (a.addedAt || 0);
      }
      return (b.addedAt || 0) - (a.addedAt || 0);
    });

    listEl.innerHTML = '';
    if (!filtered.length) {
      $('emptyLibrary').style.display = 'block';
      return;
    }
    $('emptyLibrary').style.display = 'none';

    filtered.forEach((item) => {
      const prog = window.SunoStorage.getProgress(item.id);
      const totalPages = prog.totalPages || 0;
      const pct = totalPages > 0 ? Math.min(100, Math.round((prog.page / totalPages) * 100)) : 0;

      let storageTag = '<span class="tag device">📱 Device</span>';
      if (item.storedOnDevice && item.storedInCloud) {
        storageTag = '<span class="tag synced">🔄 Synced</span>';
      } else if (item.storedInCloud) {
        storageTag = '<span class="tag cloud">☁️ Cloud</span>';
      }

      const coverHtml = item.coverDataUrl
        ? `<img class="pdf-cover-thumb" id="cover-${escapeHtml(item.id)}" src="${item.coverDataUrl}" alt="${escapeHtml(item.title)} cover" />`
        : `<div class="pdf-badge-icon" id="cover-${escapeHtml(item.id)}">PDF</div>`;

      const card = document.createElement('div');
      card.className = 'pdf-card';
      card.innerHTML = `
        <div class="pdf-card-top" data-open="${escapeHtml(item.id)}">
          ${coverHtml}
          <div class="pdf-info">
            <div class="pdf-title">${escapeHtml(item.title)}</div>
            <div class="pdf-meta">
              ${storageTag}
              <span class="tag">${escapeHtml(item.folder || 'General')}</span>
              <span>${window.SunoStorage.formatBytes(item.size)}</span>
              ${totalPages ? `<span>• Page ${prog.page}/${totalPages}</span>` : ''}
            </div>
            ${totalPages ? `<div class="progress-bar-wrap"><div class="progress-bar-fill" style="width:${pct}%"></div></div>` : ''}
          </div>
        </div>
        <div class="pdf-card-actions">
          <button class="btn sm primary" data-open-btn="${escapeHtml(item.id)}">🎧 Listen</button>
          <details class="pdf-card-menu">
            <summary aria-label="More actions for ${escapeHtml(item.title)}" title="More actions">⋮</summary>
            <div class="pdf-card-menu-popover">
              <button type="button" class="pdf-card-menu-delete" data-delete="${escapeHtml(item.id)}">Delete PDF</button>
            </div>
          </details>
        </div>
      `;

      card.querySelector('[data-open]').addEventListener('click', () => openPdfItem(item));
      card.querySelector('[data-open-btn]').addEventListener('click', () => openPdfItem(item));

      card.querySelector('[data-delete]').addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!confirm(`Delete "${item.title}"?`)) return;
        if (state.activePdf && state.activePdf.id === item.id) {
          window.SunoTTS.stop();
          state.activePdf = null;
          $('readerActive').style.display = 'none';
          $('readerEmpty').style.display = 'block';
        }
        await window.SunoStorage.deletePdf(item);
        showToast('PDF deleted.');
        refreshLibrary();
      });
      card.querySelector('.pdf-card-menu').addEventListener('click', (event) => event.stopPropagation());

      listEl.appendChild(card);

      // Auto-generate cover thumbnail once for already-stored PDFs (like existing books)
      if (!item.coverDataUrl && item.storedOnDevice) {
        ensureBookCoverGenerated(item);
      }
    });
  }

  const coverInFlight = new Set();
  async function ensureBookCoverGenerated(item) {
    if (!item || item.coverDataUrl || coverInFlight.has(item.id)) return;
    if (!window.SunoPDFEngine || !window.SunoPDFEngine.generateCoverThumbnail) return;
    coverInFlight.add(item.id);
    try {
      const buf = await window.SunoStorage.getDevicePdfBuffer(item.id);
      if (!buf) return;
      const coverDataUrl = await window.SunoPDFEngine.generateCoverThumbnail(buf, 200);
      if (!coverDataUrl) return;
      item.coverDataUrl = coverDataUrl;
      await window.SunoStorage.updateDevicePdfMeta(item.id, { coverDataUrl });
      const el = document.getElementById(`cover-${item.id}`);
      if (el && el.tagName !== 'IMG') {
        const img = document.createElement('img');
        img.className = 'pdf-cover-thumb';
        img.id = `cover-${item.id}`;
        img.src = coverDataUrl;
        img.alt = `${item.title} cover`;
        el.replaceWith(img);
      }
    } catch (e) {
      console.warn('Cover backfill warning:', e);
    } finally {
      coverInFlight.delete(item.id);
    }
  }

  /* ---- Reader (Continuous Full-PDF Scroll + Click-Any-Word Reading) ---- */
  function disconnectObservers() {
    ['renderObserver', 'scrollSpyObserver', 'textObserver'].forEach((k) => {
      if (state[k]) {
        state[k].disconnect();
        state[k] = null;
      }
    });
  }

  function resetReaderCaches() {
    state.batchScanToken += 1; // cancel any previous PDF's background OCR scan
    state.isOcrRunning = false;
    disconnectObservers();
    state.pagesData.clear();
    state.renderedPages.clear();
    state.activeWordIndex = 0;
    state.averageWordsPerPage = 0;
    state.chapters = [];
    state.lockSubtitle = '';
    state.focusPdfZoom = 1;
    lastWordPdfEl = null;
    lastWordTxtEl = null;
    lastLineTxtEl = null;
  }

  async function openPdfItem(item) {
    try {
      window.SunoTTS.stop();
      resetReaderCaches();
      showToast(`Opening "${item.title}" (${item.folder || 'PDF'})...`);
      const buf = await window.SunoStorage.loadPdfBuffer(item);
      const { numPages, defaultAspect } = await window.SunoPDFEngine.openDocument(buf, item.id);

      state.activePdf = item;
      state.numPages = numPages;
      state.defaultAspect = defaultAspect || 1.414;
      state.isScannedBook = await window.SunoPDFEngine.isMostlyScannedDocument();
      loadReadingTimeMetadata(item.id);

      const prog = window.SunoStorage.getProgress(item.id);
      const resumePage = Math.max(1, Math.min(numPages, prog.page || 1));
      const resumeSentence = prog.sentence || 0;
      state.currentPage = resumePage;
      state.activeSentenceIndex = resumeSentence;

      window.SunoStorage.saveProgress(item.id, { totalPages: numPages });

      $('readerEmpty').style.display = 'none';
      $('readerActive').style.display = 'block';
      $('readerDocTitle').textContent = item.title;
      $('totalPagesLabel').textContent = `/ ${numPages}`;
      $('pageNumberInput').max = numPages;
      $('pageNumberInput').value = resumePage;
      const mobilePageTurn = window.SunoConfig.getSettings().mobilePageTurnMode !== 'vertical';
      const navigationHint = window.innerWidth <= 768
        ? `Full screen: ${mobilePageTurn ? 'swipe left/right' : 'scroll vertically'}`
        : 'Scroll full PDF';
      $('readerDocMeta').textContent = `Page ${resumePage} of ${numPages} • ${navigationHint}`;

      switchView('reader');
      syncReaderViewModeUI();
      buildContinuousPdfStack();
      buildContinuousTextStack();

      // Scroll to last read page & pre-render it right away
      await ensurePageDataLoaded(resumePage);
      syncActivePageState(resumePage, resumeSentence, 0);
      if (getReaderViewMode() === 'pdf') {
        await ensurePdfPageRendered(resumePage);
      }
      if (resumePage > 1) {
        scrollToPage(resumePage, 'auto');
      }
      updateBookmarkButton();

      // Kick off fast one-time background scan of the entire PDF so pages never re-scan later!
      scanWholePdfInBackground(resumePage);
    } catch (err) {
      console.error('Open PDF failed:', err);
      showToast(err.message || 'Failed to open PDF.', 4000);
    }
  }

  function openDemoDoc() {
    window.SunoTTS.stop();
    resetReaderCaches();
    state.activePdf = DEMO_DOC;
    state.numPages = DEMO_DOC.pages.length;
    state.currentPage = 1;
    state.activeSentenceIndex = 0;
    state.activeWordIndex = 0;
    state.averageWordsPerPage = Math.round(
      DEMO_DOC.pages.reduce((total, sentences) => total + countWords(sentences.join(' ')), 0) / DEMO_DOC.pages.length
    );

    DEMO_DOC.pages.forEach((sents, idx) => {
      state.pagesData.set(idx + 1, {
        pageNum: idx + 1,
        rawText: sents.join(' '),
        sentences: sents,
        lines: sents.map((t) => ({ text: t, rects: [], words: [] })),
        isLikelyScanned: false,
        fromOcr: false
      });
    });

    $('readerEmpty').style.display = 'none';
    $('readerActive').style.display = 'block';
    $('readerDocTitle').textContent = DEMO_DOC.title;
    $('totalPagesLabel').textContent = `/ ${state.numPages}`;
    $('pageNumberInput').max = state.numPages;
    $('pageNumberInput').value = 1;
    $('readerDocMeta').textContent = `Page 1 of ${state.numPages}`;

    switchView('reader');
    syncReaderViewModeUI();
    buildContinuousTextStack();
    syncActivePageState(1, 0, 0);
    showToast('Demo loaded! Tap ANY word to read from there.');
  }

  function setOcrProgressUI(visible, text = '', progress = 0) {
    const bar = $('ocrStatusBar');
    bar.style.display = visible ? 'block' : 'none';
    if (visible) {
      const pct = Math.max(0, Math.min(100, Math.round((progress || 0) * 100)));
      $('ocrStatusText').textContent = text || 'Scanning page with OCR...';
      $('ocrStatusPct').textContent = `${pct}%`;
      $('ocrProgressFill').style.width = `${pct}%`;
    }
  }

  function syncReaderViewModeUI() {
    const isDemo = Boolean(state.activePdf && state.activePdf.isDemo);
    const viewMode = isDemo ? 'text' : getReaderViewMode();
    $('readerToolbarRow').style.display = isDemo ? 'none' : 'flex';
    $('viewPdfModeBtn').classList.toggle('active', viewMode === 'pdf');
    $('viewTextModeBtn').classList.toggle('active', viewMode === 'text');
    $('pdfCanvasWrapper').style.display = !isDemo && viewMode === 'pdf' ? 'flex' : 'none';
    $('readerTextContainer').style.display = isDemo || viewMode === 'text'
      ? (isMobilePageFlipEnabled() ? 'flex' : 'block')
      : 'none';
    applyFocusFontScale();
  }

  function buildContinuousPdfStack() {
    const wrapper = $('pdfCanvasWrapper');
    wrapper.innerHTML = '';
    if (!state.activePdf || state.activePdf.isDemo) return;

    const aspect = state.defaultAspect || 1.414;
    for (let p = 1; p <= state.numPages; p++) {
      const card = document.createElement('div');
      card.className = 'pdf-page-card';
      card.id = `pdf-card-${p}`;
      card.dataset.page = String(p);
      card.innerHTML = `
        <div class="pdf-page-card-header">
          <span>Page ${p} / ${state.numPages}</span>
          <span id="pdf-page-status-${p}"></span>
        </div>
        <div class="pdf-page-stage" id="pdf-stage-${p}" style="aspect-ratio: 1 / ${aspect};">
          <div class="pdf-page-placeholder" id="pdf-ph-${p}">Loading Page ${p}...</div>
          <canvas id="pdf-canvas-${p}"></canvas>
          <div class="pdf-highlight-layer" id="pdf-hl-${p}"></div>
        </div>
      `;
      wrapper.appendChild(card);
    }

    // Lazy render visible + nearby pages so even 200-page PDFs stay fast on phones
    if ('IntersectionObserver' in window) {
      state.renderObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const p = Number(entry.target.dataset.page);
            if (p) ensurePdfPageRendered(p);
          }
        });
      }, { rootMargin: '600px 0px' });

      state.scrollSpyObserver = new IntersectionObserver(updateCurrentPageFromEntries, {
        threshold: [0.25, 0.5, 0.75]
      });

      wrapper.querySelectorAll('.pdf-page-card').forEach((card) => {
        state.renderObserver.observe(card);
        state.scrollSpyObserver.observe(card);
      });
    }
  }

  function buildContinuousTextStack() {
    const container = $('readerTextContainer');
    container.innerHTML = '';
    if (!state.activePdf) return;

    for (let p = 1; p <= state.numPages; p++) {
      const sec = document.createElement('div');
      sec.className = 'text-page-section';
      sec.id = `text-page-${p}`;
      sec.dataset.page = String(p);
      sec.innerHTML = `
        <div class="text-page-divider">Page ${p} / ${state.numPages}</div>
        <div class="text-page-body" id="text-body-${p}">
          <span class="hint">Loading page ${p}...</span>
        </div>
      `;
      container.appendChild(sec);
    }

    if (state.activePdf.isDemo) {
      for (let p = 1; p <= state.numPages; p++) {
        renderTextPageContent(p, state.pagesData.get(p));
      }
      return;
    }

    if ('IntersectionObserver' in window) {
      state.textObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const p = Number(entry.target.dataset.page);
            if (p) ensurePageDataLoaded(p).then((pd) => renderTextPageContent(p, pd));
          }
        });
      }, { rootMargin: '500px 0px' });

      if (!state.scrollSpyObserver) {
        state.scrollSpyObserver = new IntersectionObserver(updateCurrentPageFromEntries, {
          threshold: [0.25, 0.5, 0.75]
        });
      }

      container.querySelectorAll('.text-page-section').forEach((sec) => {
        state.textObserver.observe(sec);
        state.scrollSpyObserver.observe(sec);
      });
    }
  }

  function updateCurrentPageFromEntries(entries) {
    let best = null;
    entries.forEach((entry) => {
      if (entry.isIntersecting && (!best || entry.intersectionRatio > best.intersectionRatio)) {
        best = entry;
      }
    });
    if (best && !window.SunoTTS.getState().isPlaying) {
      const pageNum = Number(best.target.dataset.page);
      if (pageNum && pageNum !== state.currentPage) {
        state.currentPage = pageNum;
        $('pageNumberInput').value = pageNum;
        $('readerDocMeta').textContent = `Page ${pageNum} of ${state.numPages}`;
        updateBookmarkButton();
      }
    }
  }

  async function ensurePageDataLoaded(pageNum) {
    if (state.pagesData.has(pageNum)) {
      return state.pagesData.get(pageNum);
    }
    if (!state.activePdf || state.activePdf.isDemo) return null;
    const settings = window.SunoConfig.getSettings();
    const ocrLang = settings.ocrLang || 'eng+hin';
    const pageData = await window.SunoPDFEngine.extractPage(pageNum, ocrLang, settings.ocrMode || 'print');
    state.pagesData.set(pageNum, pageData);
    renderTextPageContent(pageNum, pageData);
    return pageData;
  }

  async function ensurePdfPageRendered(pageNum) {
    if (!state.activePdf || state.activePdf.isDemo) return;
    if (state.renderedPages.has(pageNum)) return;

    const canvas = $(`pdf-canvas-${pageNum}`);
    const stage = $(`pdf-stage-${pageNum}`);
    const ph = $(`pdf-ph-${pageNum}`);
    if (!canvas || !stage) return;

    state.renderedPages.add(pageNum);
    try {
      const wrapper = $('pdfCanvasWrapper');
      stage.style.width = '';
      const availableW = Math.max(1, Math.min(920, stage.clientWidth || wrapper.clientWidth || window.innerWidth - 40));
      let availableH;
      if (state.focusMode && window.innerWidth <= 768) {
        const card = stage.closest('.pdf-page-card');
        const cardStyles = getComputedStyle(card);
        const reservedHeight = parseFloat(cardStyles.paddingTop) + parseFloat(cardStyles.paddingBottom);
        availableH = Math.max(1, Math.min(card.clientHeight, window.innerHeight) - reservedHeight);
      }
      const size = await window.SunoPDFEngine.renderPageToCanvas(
        pageNum,
        canvas,
        availableW,
        false,
        availableH
      );
      if (size) {
        stage.style.width = `${size.cssWidth}px`;
        stage.style.aspectRatio = `${size.cssWidth} / ${size.cssHeight}`;
        const crop = size.crop || { x: 0, y: 0, w: 1, h: 1 };
        stage.dataset.cropX = String(crop.x);
        stage.dataset.cropY = String(crop.y);
        stage.dataset.cropWidth = String(crop.w);
        stage.dataset.cropHeight = String(crop.h);
      }
      applyFocusFontScale();
      if (ph) ph.style.display = 'none';

      const pageData = await ensurePageDataLoaded(pageNum);
      renderPdfPageOverlay(pageNum, pageData);
    } catch (err) {
      state.renderedPages.delete(pageNum);
      console.warn(`Render page ${pageNum} error:`, err);
    }
  }

  /* ---- Word Dictionary (Hindi & English Meaning) ---- */
  let dictCurrentWord = '';
  let dictCurrentLocation = null; // { pageNum, lineIdx, wordIdx }
  let pendingSelectedText = '';
  const dictCache = new Map();

  function cleanLookupWord(raw) {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^["'“”‘’()[\]{},.;:!?।—–\-]+|["'“”‘’()[\]{},.;:!?।—–\-]+$/g, '')
      .trim()
      .slice(0, 80);
  }

  function cleanGloss(text) {
    return String(text || '')
      .replace(/^[.,;:!?'"“”‘’\-—–\s]+|[,;।.:\-—–\s]+$/g, '')
      .trim();
  }

  function isValidWordGloss(gloss, tl, inputLower) {
    if (!gloss) return false;
    if (gloss.toLowerCase() === inputLower) return false;
    if (gloss.length > 34) return false;
    if (gloss.split(/\s+/).length > 4) return false;
    if (tl === 'hi' && !/[\u0900-\u097F]/.test(gloss)) return false;
    if (tl === 'en' && (!/[a-zA-Z]/.test(gloss) || /[\u0900-\u097F]/.test(gloss))) return false;
    return true;
  }

  function getEnglishStemCandidates(rawWord) {
    const base = String(rawWord || '').toLowerCase().trim();
    const cands = [base];
    const add = (s) => { if (s && s.length >= 2 && !cands.includes(s)) cands.push(s); };
    if (base.length > 4 && base.endsWith('ies')) add(base.slice(0, -3) + 'y');
    if (base.length > 3 && base.endsWith('es')) add(base.slice(0, -2));
    if (base.length > 3 && base.endsWith('s')) add(base.slice(0, -1));
    if (base.length > 4 && base.endsWith('ied')) add(base.slice(0, -3) + 'y');
    if (base.length > 3 && base.endsWith('ed')) {
      add(base.slice(0, -2));
      add(base.slice(0, -1));
      const stem = base.slice(0, -2);
      if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
        add(stem.slice(0, -1));
      }
    }
    if (base.length > 4 && base.endsWith('ing')) {
      const stem = base.slice(0, -3);
      add(stem);
      add(stem + 'e');
      if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
        add(stem.slice(0, -1));
      }
    }
    return cands;
  }

  async function fetchDefinitionClientFallback(word) {
    const isHindi = /[\u0900-\u097F]/.test(word);
    const out = {
      word,
      source_lang: isHindi ? 'hi' : 'en',
      hindi_meaning: isHindi ? word : '',
      english_meaning: '',
      part_of_speech: '',
      phonetic: '',
      example: '',
      synonyms: []
    };

    const translatePair = async (q, sl, tl) => {
      const qLower = q.toLowerCase();
      // 1. Google dict-chrome-ex endpoint (CORS enabled, returns exact part-of-speech dictionary glosses!)
      try {
        const url =
          `https://clients5.google.com/translate_a/single?client=dict-chrome-ex&sl=${sl}&tl=${tl}&dt=t&dt=bd&q=${encodeURIComponent(q)}`;
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            const primRaw = Array.isArray(data[0])
              ? data[0].map((p) => (p && p[0]) || '').join('')
              : '';
            const primary = cleanGloss(primRaw);
            const glosses = [];
            const seen = new Set();
            const pushGloss = (term) => {
              const g = cleanGloss(term);
              const k = g.toLowerCase();
              if (!isValidWordGloss(g, tl, qLower) || seen.has(k)) return;
              seen.add(k);
              glosses.push(g);
            };
            if (primary) pushGloss(primary);

            if (Array.isArray(data[1])) {
              // Prefer real part-of-speech tagged dictionary groups (skips Romanized transliterations like "barsaat")
              const tagged = data[1].filter((g) => Array.isArray(g) && g[0] && Array.isArray(g[1]));
              const untagged = data[1].filter((g) => Array.isArray(g) && !g[0] && Array.isArray(g[1]));
              for (const group of tagged.slice(0, 2)) {
                for (const term of group[1].slice(0, 4)) pushGloss(term);
              }
              if (glosses.length < 3 && (tl === 'hi' || !tagged.length)) {
                for (const group of untagged.slice(0, 1)) {
                  for (const term of group[1].slice(0, 3)) {
                    // For hi->en skip untagged terms if we already have a good primary English meaning
                    if (tl === 'en' && glosses.length >= 1) break;
                    pushGloss(term);
                  }
                }
              }
            }
            if (glosses.length) return glosses.slice(0, 4).join(', ');
          }
        }
      } catch (e) {}

      // 2. Fallback: MyMemory (strictly score exact single-word matches, never sentence translations)
      try {
        const res = await fetch(
          `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${sl}|${tl}`
        );
        if (res.ok) {
          const j = await res.json();
          const candidates = [];
          const seen = new Set();
          const pushCand = (txt) => {
            const g = cleanGloss(txt);
            const k = g.toLowerCase();
            if (!isValidWordGloss(g, tl, qLower) || seen.has(k)) return;
            seen.add(k);
            candidates.push(g);
          };
          const matches = Array.isArray(j && j.matches) ? j.matches : [];
          // First pass: exact segment match only
          for (const m of matches) {
            if (cleanGloss(m && m.segment).toLowerCase() === qLower) {
              pushCand(m && m.translation);
            }
          }
          // Second pass: responseData.translatedText if it's a valid short word gloss
          pushCand(j && j.responseData && j.responseData.translatedText);
          if (candidates.length) return candidates.slice(0, 3).join(', ');
        }
      } catch (e) {}
      return '';
    };

    const fetchEnDef = async (w) => {
      if (!w || w.includes(' ')) return null;
      const cands = getEnglishStemCandidates(w);
      for (const c of cands) {
        try {
          const r = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(c)}`);
          if (!r.ok) continue;
          const data = await r.json();
          if (Array.isArray(data) && data[0]) {
            const entry = data[0];
            let phonetic = entry.phonetic || '';
            if (!phonetic && Array.isArray(entry.phonetics)) {
              const pObj = entry.phonetics.find((p) => p && p.text);
              if (pObj) phonetic = pObj.text;
            }
            const meanings = Array.isArray(entry.meanings) ? entry.meanings : [];
            let pos = '';
            let definition = '';
            let example = '';
            const synonyms = [];
            for (const m of meanings) {
              if (!m) continue;
              const defs = Array.isArray(m.definitions) ? m.definitions : [];
              if (!definition && defs[0] && defs[0].definition) {
                pos = m.partOfSpeech || '';
                definition = defs[0].definition;
              }
              // Scan ALL definitions across ALL meanings to find a real English example sentence!
              if (!example) {
                for (const d of defs) {
                  const ex = (d && d.example || '').trim();
                  if (ex && ex.length >= 12 && ex.length <= 160) {
                    example = ex;
                    break;
                  }
                }
              }
              for (const s of (m.synonyms || []).slice(0, 4)) {
                if (s && !synonyms.includes(s)) synonyms.push(s);
              }
            }
            if (definition) {
              return {
                phonetic,
                part_of_speech: pos,
                english_meaning: definition,
                example,
                synonyms: synonyms.slice(0, 4)
              };
            }
          }
        } catch (e) {}
      }
      return null;
    };

    if (isHindi) {
      const en = await translatePair(word, 'hi', 'en');
      if (en) {
        const primaryEn = en.split(',')[0].trim();
        const [def, hiBack] = await Promise.all([fetchEnDef(primaryEn), translatePair(primaryEn, 'en', 'hi')]);
        out.hindi_meaning = hiBack || word;
        if (def && def.english_meaning) {
          out.english_meaning = `${en} — ${def.english_meaning}`;
          out.part_of_speech = def.part_of_speech;
          out.phonetic = def.phonetic;
          out.example = def.example;
          out.synonyms = def.synonyms;
        } else {
          out.english_meaning = en;
        }
      }
    } else {
      const [hi, def] = await Promise.all([translatePair(word, 'en', 'hi'), fetchEnDef(word)]);
      out.hindi_meaning = hi;
      if (def) {
        out.english_meaning = def.english_meaning;
        out.part_of_speech = def.part_of_speech;
        out.phonetic = def.phonetic;
        out.example = def.example;
        out.synonyms = def.synonyms;
      }
    }
    return out;
  }

  async function lookupWordMeaning(word) {
    const cacheKey = word.toLowerCase();
    if (dictCache.has(cacheKey)) return dictCache.get(cacheKey);

    // Query free CORS-enabled dictionary APIs directly from the user's browser first.
    // Avoids Render cold-start latency and shared cloud-IP rate limits (429 on gtx/MyMemory).
    const direct = await fetchDefinitionClientFallback(word);
    if (direct && direct.hindi_meaning && direct.english_meaning) {
      dictCache.set(cacheKey, direct);
      return direct;
    }

    // Fallback/enrichment via backend /define if either meaning is still missing
    const backendUrl = (window.SunoConfig.getSettings().ttsBackendUrl || '').replace(/\/+$/, '');
    if (backendUrl) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(`${backendUrl}/define?word=${encodeURIComponent(word)}`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          if (data) {
            const merged = {
              word: direct.word || data.word || word,
              source_lang: direct.source_lang || data.source_lang,
              hindi_meaning: cleanGloss(direct.hindi_meaning || data.hindi_meaning || ''),
              english_meaning: direct.english_meaning || data.english_meaning || '',
              part_of_speech: direct.part_of_speech || data.part_of_speech || '',
              phonetic: direct.phonetic || data.phonetic || '',
              example: direct.example || data.example || '',
              synonyms: (direct.synonyms && direct.synonyms.length ? direct.synonyms : data.synonyms) || []
            };
            if (merged.hindi_meaning || merged.english_meaning) {
              dictCache.set(cacheKey, merged);
              return merged;
            }
          }
        }
      } catch (e) {
        clearTimeout(timer);
      }
    }

    if (direct && (direct.hindi_meaning || direct.english_meaning)) {
      dictCache.set(cacheKey, direct);
    }
    return direct;
  }

  async function openWordMeaning(rawWord, pageNum = null, lineIdx = null, wordIdx = null) {
    const word = cleanLookupWord(rawWord);
    if (!word) return;

    // Pause active reading immediately when the meaning modal opens
    const ttsState = window.SunoTTS.getState();
    if (ttsState.isPlaying && !ttsState.isPaused) {
      window.SunoTTS.pause();
    }

    // Gentle haptic pulse on mobile long-press
    if (navigator.vibrate) {
      try { navigator.vibrate(18); } catch (e) {}
    }

    dictCurrentWord = word;
    dictCurrentLocation =
      pageNum !== null && lineIdx !== null && wordIdx !== null
        ? { pageNum, lineIdx, wordIdx }
        : null;

    $('selectionMeaningFab').classList.remove('visible');
    $('dictWordTitle').textContent = word;
    $('dictPhonetic').textContent = '';
    $('dictPosBadge').style.display = 'none';
    $('dictHindiMeaning').textContent = '—';
    $('dictEnglishMeaning').textContent = '—';
    $('dictExampleWrap').style.display = 'none';
    $('dictExample').textContent = '';
    $('dictSynonyms').innerHTML = '';
    $('dictReadFromHereBtn').style.display = dictCurrentLocation ? 'inline-flex' : 'none';
    $('dictLoading').style.display = 'block';
    $('dictContent').style.opacity = '0.4';
    openModal('dictionaryModal');

    try {
      const data = await lookupWordMeaning(word);
      if (dictCurrentWord !== word) return;
      $('dictLoading').style.display = 'none';
      $('dictContent').style.opacity = '1';

      $('dictPhonetic').textContent = data.phonetic || '';
      if (data.part_of_speech) {
        $('dictPosBadge').textContent = data.part_of_speech;
        $('dictPosBadge').style.display = 'inline-flex';
      }
      $('dictHindiMeaning').textContent = data.hindi_meaning || 'Meaning not found';
      $('dictEnglishMeaning').textContent = data.english_meaning || 'Definition not found';

      if (data.example) {
        $('dictExample').textContent = `"${data.example}"`;
        $('dictExampleWrap').style.display = 'block';
      }
      const synWrap = $('dictSynonyms');
      synWrap.innerHTML = '';
      (data.synonyms || []).forEach((syn) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'dict-syn-chip';
        chip.textContent = syn;
        chip.addEventListener('click', () => openWordMeaning(syn));
        synWrap.appendChild(chip);
      });
    } catch (err) {
      $('dictLoading').style.display = 'none';
      $('dictContent').style.opacity = '1';
      $('dictHindiMeaning').textContent = 'Could not load meaning';
      $('dictEnglishMeaning').textContent = 'Check your internet connection.';
    }
  }

  function speakSingleWord(word) {
    if (!word) return;
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(word);
        utter.lang = /[\u0900-\u097F]/.test(word) ? 'hi-IN' : 'en-IN';
        utter.rate = 0.9;
        window.speechSynthesis.speak(utter);
        return;
      } catch (e) {}
    }
    showToast(`Word: ${word}`);
  }

  /**
   * Attach dual interaction to every word box/span:
   *  - Quick Tap: jump & read aloud from this exact word
   *  - Long-Press (450ms) / Right-Click / Shift+Click: open Hindi & English Meaning!
   */
  function attachWordInteractions(el, wordText, pageNum, lineIdx, wordIdx) {
    let pressTimer = null;
    let longPressFired = false;
    let startX = 0;
    let startY = 0;

    const cancelPress = () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    };

    el.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      longPressFired = false;
      startX = e.clientX;
      startY = e.clientY;
      cancelPress();
      pressTimer = setTimeout(() => {
        longPressFired = true;
        openWordMeaning(wordText, pageNum, lineIdx, wordIdx);
      }, 450);
    });

    el.addEventListener('pointermove', (e) => {
      if (!pressTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
        cancelPress();
      }
    });

    el.addEventListener('pointerup', cancelPress);
    el.addEventListener('pointercancel', cancelPress);
    el.addEventListener('pointerleave', cancelPress);

    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cancelPress();
      openWordMeaning(wordText, pageNum, lineIdx, wordIdx);
    });

    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (longPressFired) {
        longPressFired = false;
        return;
      }
      if (e.shiftKey) {
        openWordMeaning(wordText, pageNum, lineIdx, wordIdx);
        return;
      }
      // If user drag-selected text inside Text View, show meaning pill instead of jumping playback
      const sel = window.getSelection ? String(window.getSelection()).trim() : '';
      if (sel && sel.length > 0 && el.classList.contains('word-span')) {
        return;
      }
      jumpAndReadFrom(pageNum, lineIdx, wordIdx);
    });
  }

  function mapPdfRectToCrop(rect, crop) {
    const cropLeft = crop.x * 100;
    const cropTop = crop.y * 100;
    const cropRight = cropLeft + crop.w * 100;
    const cropBottom = cropTop + crop.h * 100;
    const left = Math.max(Number(rect.x) || 0, cropLeft);
    const top = Math.max(Number(rect.y) || 0, cropTop);
    const right = Math.min((Number(rect.x) || 0) + (Number(rect.w) || 0), cropRight);
    const bottom = Math.min((Number(rect.y) || 0) + (Number(rect.h) || 0), cropBottom);
    if (right <= left || bottom <= top) return null;

    return {
      x: ((left - cropLeft) / (crop.w * 100)) * 100,
      y: ((top - cropTop) / (crop.h * 100)) * 100,
      w: ((right - left) / (crop.w * 100)) * 100,
      h: ((bottom - top) / (crop.h * 100)) * 100
    };
  }

  function renderPdfPageOverlay(pageNum, pageData) {
    const layer = $(`pdf-hl-${pageNum}`);
    const statusEl = $(`pdf-page-status-${pageNum}`);
    const stage = $(`pdf-stage-${pageNum}`);
    if (!layer) return;
    layer.innerHTML = '';

    if (!pageData) return;
    const crop = stage ? {
      x: Number(stage.dataset.cropX) || 0,
      y: Number(stage.dataset.cropY) || 0,
      w: Number(stage.dataset.cropWidth) || 1,
      h: Number(stage.dataset.cropHeight) || 1
    } : { x: 0, y: 0, w: 1, h: 1 };

    if (pageData.fromOcr) {
      if (statusEl) statusEl.innerHTML = '<span class="ocr-badge">✓ OCR Ready</span>';
    } else if (pageData.isLikelyScanned) {
      if (statusEl) statusEl.innerHTML = '<span style="color:#f59e0b;">Scanned Photo</span>';
      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'pdf-page-ocr-cta';
      cta.innerHTML = `🔍 Scan Page ${pageNum} (OCR) to Read`;
      cta.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerOcrForPage(pageNum, true);
      });
      layer.appendChild(cta);
      return;
    } else {
      if (statusEl) statusEl.textContent = '';
    }

    (pageData.lines || []).forEach((line, lineIdx) => {
      // Soft line highlight background band
      (line.rects || []).forEach((r) => {
        const visibleRect = mapPdfRectToCrop(r, crop);
        if (!visibleRect) return;
        const lbox = document.createElement('div');
        const isLineActive = state.currentPage === pageNum && state.activeSentenceIndex === lineIdx;
        lbox.className = `pdf-line-box ${isLineActive ? 'active' : ''}`;
        lbox.dataset.page = String(pageNum);
        lbox.dataset.idx = String(lineIdx);
        lbox.style.left = `${visibleRect.x}%`;
        lbox.style.top = `${visibleRect.y}%`;
        lbox.style.width = `${visibleRect.w}%`;
        lbox.style.height = `${visibleRect.h}%`;
        layer.appendChild(lbox);
      });

      // Exact clickable WORD boxes right on top of every PDF word!
      const words = Array.isArray(line.words) && line.words.length ? line.words : [];
      if (words.length) {
        words.forEach((w, wordIdx) => {
          const visibleRect = mapPdfRectToCrop(w, crop);
          if (!visibleRect) return;
          const wbox = document.createElement('div');
          const isWordActive =
            state.currentPage === pageNum &&
            state.activeSentenceIndex === lineIdx &&
            state.activeWordIndex === wordIdx;
          wbox.className = `pdf-word-box ${isWordActive ? 'active' : ''}`;
          wbox.dataset.page = String(pageNum);
          wbox.dataset.idx = String(lineIdx);
          wbox.dataset.widx = String(wordIdx);
          wbox.style.left = `${visibleRect.x}%`;
          wbox.style.top = `${visibleRect.y}%`;
          wbox.style.width = `${visibleRect.w}%`;
          wbox.style.height = `${visibleRect.h}%`;
          wbox.title = `Tap to read • Hold/Right-click for meaning: "${w.text}"`;
          attachWordInteractions(wbox, w.text, pageNum, lineIdx, wordIdx);
          layer.appendChild(wbox);
        });
      } else if (line.rects && line.rects[0]) {
        // Fallback: click line
        const r = line.rects[0];
        const visibleRect = mapPdfRectToCrop(r, crop);
        if (!visibleRect) return;
        const hit = document.createElement('div');
        hit.className = 'pdf-word-box';
        hit.style.left = `${visibleRect.x}%`;
        hit.style.top = `${visibleRect.y}%`;
        hit.style.width = `${visibleRect.w}%`;
        hit.style.height = `${visibleRect.h}%`;
        attachWordInteractions(hit, line.text, pageNum, lineIdx, 0);
        layer.appendChild(hit);
      }
    });
  }

  function renderTextPageContent(pageNum, pageData) {
    const body = $(`text-body-${pageNum}`);
    if (!body || !pageData) return;
    body.innerHTML = '';

    if (!pageData.sentences || !pageData.sentences.length) {
      const box = document.createElement('div');
      box.className = 'scanned-notice';
      box.innerHTML = `<strong>🔍 Scanned photo page (${pageNum}).</strong><br />`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn primary sm';
      btn.style.marginTop = '8px';
      btn.textContent = `Scan Page ${pageNum} with Hindi + English OCR`;
      btn.onclick = () => triggerOcrForPage(pageNum, true);
      box.appendChild(btn);
      body.appendChild(box);
      return;
    }

    pageData.sentences.forEach((lineText, lineIdx) => {
      const lineWrap = document.createElement('div');
      lineWrap.className = `sentence ${state.currentPage === pageNum && state.activeSentenceIndex === lineIdx ? 'active' : ''}`;
      lineWrap.style.display = 'inline';
      lineWrap.dataset.page = String(pageNum);
      lineWrap.dataset.idx = String(lineIdx);

      const tokens = lineText.split(/\s+/).filter(Boolean);
      tokens.forEach((tok, wordIdx) => {
        const wSpan = document.createElement('span');
        const isActiveWord =
          state.currentPage === pageNum &&
          state.activeSentenceIndex === lineIdx &&
          state.activeWordIndex === wordIdx;
        wSpan.className = `word-span ${isActiveWord ? 'active' : ''}`;
        wSpan.dataset.page = String(pageNum);
        wSpan.dataset.idx = String(lineIdx);
        wSpan.dataset.widx = String(wordIdx);
        wSpan.textContent = tok;
        wSpan.title = `Tap to read • Hold/Right-click for meaning: "${tok}"`;
        attachWordInteractions(wSpan, tok, pageNum, lineIdx, wordIdx);
        lineWrap.appendChild(wSpan);
        lineWrap.appendChild(document.createTextNode(' '));
      });

      body.appendChild(lineWrap);
    });
  }

  function syncActivePageState(pageNum, lineIdx = 0, wordIdx = 0) {
    state.currentPage = pageNum;
    state.activeSentenceIndex = lineIdx;
    state.activeWordIndex = wordIdx;
    const pd = state.pagesData.get(pageNum);
    state.currentPageData = pd || null;
    state.currentSentences = pd ? pd.sentences : [];

    $('pageNumberInput').value = pageNum;
    $('readerDocMeta').textContent = `Page ${pageNum} of ${state.numPages}`;
    $('ocrBadge').style.display = pd && pd.fromOcr ? 'inline-flex' : 'none';
    $('ocrBadge').textContent = pd && pd.reviewed
      ? '✓ Reviewed'
      : pd && pd.needsReview ? '⚠ Verify OCR' : '✓ OCR';
    $('reviewOcrBtn').style.display = pd && pd.fromOcr ? '' : 'none';
    $('mathpixOcrBtn').style.display = pd && (pd.isLikelyScanned || pd.fromOcr) ? '' : 'none';
    updateBookmarkButton();
    updateReadingTimeEstimates();
  }

  async function jumpAndReadFrom(pageNum, lineIdx = 0, wordIdx = 0) {
    const pd = await ensurePageDataLoaded(pageNum);
    if (!pd || !pd.sentences.length) {
      if (pd && pd.isLikelyScanned && !pd.fromOcr) {
        await triggerOcrForPage(pageNum, true);
      } else {
        showToast('No readable text on this page.');
      }
      return;
    }
    const safeLine = Math.max(0, Math.min(pd.sentences.length - 1, lineIdx));
    syncActivePageState(pageNum, safeLine, Math.max(0, wordIdx));
    highlightWord(pageNum, safeLine, Math.max(0, wordIdx), false);
    startReading(safeLine, Math.max(0, wordIdx));
  }

  async function triggerOcrForPage(pageNum, autoStartPlay = false) {
    if (!state.activePdf || state.activePdf.isDemo || state.isOcrRunning) return;
    const settings = window.SunoConfig.getSettings();
    const lang = settings.ocrLang || 'eng+hin';
    const ocrMode = settings.ocrMode || 'print';
    state.isOcrRunning = true;
    $('rescanOcrBtn').disabled = true;
    const modeLabel = ocrMode === 'handwriting' ? 'local handwriting' : lang;
    setOcrProgressUI(true, `Scanning Page ${pageNum} (${modeLabel} OCR)...`, 0.04);

    try {
      const ocrData = await window.SunoPDFEngine.runOcrOnPage(
        pageNum,
        lang,
        ({ status, progress }) => setOcrProgressUI(true, `Page ${pageNum}: ${status}`, progress),
        ocrMode
      );

      state.pagesData.set(pageNum, ocrData);
      if (state.currentPage === pageNum) {
        syncActivePageState(pageNum, 0, 0);
      }
      renderTextPageContent(pageNum, ocrData);
      renderPdfPageOverlay(pageNum, ocrData);
      setOcrProgressUI(false);

      if (ocrData.sentences.length > 0) {
        const reviewNotice = ocrData.needsReview
          ? ' Handwriting result is uncertain; check it in Text View.'
          : '';
        showToast(`Page ${pageNum} scanned! ${ocrData.sentences.length} lines ready.${reviewNotice}`, 4200);
        if (autoStartPlay && !ocrData.needsReview) {
          syncActivePageState(pageNum, 0, 0);
          startReading(0, 0);
        }
      } else {
        showToast(`No readable text detected on Page ${pageNum}.`, 3600);
      }
    } catch (err) {
      console.error('OCR failed:', err);
      setOcrProgressUI(false);
      showToast(err.message || 'OCR scanning failed.', 4200);
    } finally {
      state.isOcrRunning = false;
      $('rescanOcrBtn').disabled = false;
    }
  }

  function mathpixMarkdownToSpeechText(markdown) {
    let text = String(markdown || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\\(?:begin|end)\{[^}]+\}/g, ' ')
      .replace(/\\(?:text|mathrm|mathbf|mathit)\{([^{}]*)\}/g, '$1')
      .replace(/\\\(|\\\)|\\\[|\\\]/g, ' ')
      .replace(/\\\\/g, '\n')
      .replace(/\$\$?([^$]+)\$\$?/g, '$1');

    for (let pass = 0; pass < 4; pass += 1) {
      text = text
        .replace(/\\(?:d?frac)\{([^{}]+)\}\{([^{}]+)\}/g, '$1 divided by $2')
        .replace(/\\sqrt(?:\[[^\]]+\])?\{([^{}]+)\}/g, 'square root of $1')
        .replace(/([A-Za-z0-9])_\{([^{}]+)\}/g, '$1 subscript $2')
        .replace(/([A-Za-z0-9])\^\{([^{}]+)\}/g, '$1 to the power $2');
    }

    const latexWords = {
      alpha: 'alpha', beta: 'beta', gamma: 'gamma', Gamma: 'gamma',
      delta: 'delta', Delta: 'delta', epsilon: 'epsilon', varepsilon: 'epsilon',
      zeta: 'zeta', eta: 'eta', theta: 'theta', vartheta: 'theta',
      kappa: 'kappa', lambda: 'lambda', Lambda: 'lambda', mu: 'mu',
      nu: 'nu', xi: 'xi', Xi: 'xi', pi: 'pi', varpi: 'pi',
      rho: 'rho', varrho: 'rho', sigma: 'sigma', varsigma: 'sigma',
      tau: 'tau', phi: 'phi', varphi: 'phi', chi: 'chi', psi: 'psi',
      Psi: 'psi', omega: 'omega', Omega: 'omega', times: 'times', cdot: 'times',
      pm: 'plus or minus',
      approx: 'approximately equal to', neq: 'not equal to', leq: 'less than or equal to',
      geq: 'greater than or equal to', infty: 'infinity', rightarrow: 'goes to',
      to: 'goes to', div: 'divided by', propto: 'is proportional to',
      perp: 'is perpendicular to', parallel: 'is parallel to',
      sum: 'sum', int: 'integral', oint: 'closed integral', partial: 'partial',
      nabla: 'nabla', degree: 'degrees', sin: 'sine', cos: 'cosine', tan: 'tangent',
      log: 'log', ln: 'natural log', lim: 'limit'
    };
    text = text
      .replace(/\\([A-Za-z]+)/g, (_match, command) => latexWords[command] || ' ')
      .replace(/\\%/g, ' percent ')
      .replace(/([A-Za-z0-9])_([A-Za-z0-9]+)/g, '$1 subscript $2')
      .replace(/([A-Za-z0-9])\^([A-Za-z0-9]+)/g, '$1 to the power $2')
      .replace(/[{}$`*_#]/g, ' ')
      .replace(/[=]/g, ' equals ')
      .replace(/[+]/g, ' plus ')
      .replace(/[×·]/g, ' times ')
      .replace(/[÷/]/g, ' divided by ')
      .replace(/[−-]/g, ' minus ')
      .replace(/[≤]/g, ' less than or equal to ')
      .replace(/[≥]/g, ' greater than or equal to ')
      .replace(/[≠]/g, ' not equal to ')
      .replace(/[≈]/g, ' approximately equal to ')
      .replace(/\|/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return text;
  }

  function openOcrReviewModal(pageNum = state.currentPage) {
    const pageData = state.pagesData.get(pageNum);
    if (!pageData || !pageData.fromOcr) {
      showToast('Run OCR on this scanned page before reviewing its text.');
      return;
    }
    $('ocrReviewText').value = (pageData.sentences || []).join('\n');
    const source = pageData.ocrSource === 'mathpix' ? 'Mathpix cloud OCR' : 'On-device OCR';
    const confidence = Number.isFinite(pageData.ocrConfidence)
      ? ` • OCR confidence ${Math.round(pageData.ocrConfidence)}%`
      : '';
    $('ocrReviewHint').textContent =
      `Page ${pageNum} • ${source}${confidence}. Check words, symbols, and equations; corrections are saved on this device.`;
    $('ocrReviewModal').dataset.page = String(pageNum);
    openModal('ocrReviewModal');
  }

  async function saveReviewedOcrText() {
    const pageNum = Number($('ocrReviewModal').dataset.page) || state.currentPage;
    const pageData = state.pagesData.get(pageNum);
    if (!pageData || !pageData.fromOcr) {
      closeModal('ocrReviewModal');
      return;
    }

    const sentences = $('ocrReviewText').value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!sentences.length) {
      showToast('Add or keep at least one line of recognized text.');
      return;
    }

    const reviewedLines = sentences.map((text) => ({ text, rects: [], words: [] }));
    const reviewedPageData = {
      ...pageData,
      lines: reviewedLines,
      sentences,
      rawText: sentences.join('\n'),
      reviewed: true,
      needsReview: false
    };
    state.pagesData.set(pageNum, reviewedPageData);
    renderTextPageContent(pageNum, reviewedPageData);
    renderPdfPageOverlay(pageNum, reviewedPageData);
    if (pageNum === state.currentPage) {
      syncActivePageState(pageNum, 0, 0);
    }

    const settings = window.SunoConfig.getSettings();
    const lang = reviewedPageData.ocrLang || settings.ocrLang || 'eng+hin';
    const mode = reviewedPageData.ocrMode || settings.ocrMode || 'print';
    const saved = await window.SunoStorage.saveOcrCache(
      state.activePdf && state.activePdf.id,
      pageNum,
      lang,
      {
        lines: reviewedLines,
        confidence: reviewedPageData.ocrConfidence,
        ocrMode: mode,
        ocrSource: reviewedPageData.ocrSource || 'local',
        reviewed: true,
        needsReview: false,
        originalMathpixText: reviewedPageData.originalMathpixText || ''
      },
      mode
    );
    window.SunoPDFEngine.clearPageCache();
    closeModal('ocrReviewModal');
    showToast(
      saved
        ? 'Reviewed text saved on this device. You can now listen.'
        : 'Text updated for this session, but could not be saved to device storage.',
      4200
    );
  }

  async function triggerMathpixOcrForPage(pageNum) {
    if (!state.activePdf || state.activePdf.isDemo || state.isOcrRunning) return;
    const accessToken = $('settingOcrAccessToken').value.trim();
    if (!accessToken) {
      showToast('Add your private OCR access token in Settings first.', 4200);
      return;
    }

    const settings = window.SunoConfig.getSettings();
    const backendUrl = String(settings.ttsBackendUrl || '').trim().replace(/\/+$/, '');
    if (!backendUrl) {
      showToast('Set the OCR-enabled backend URL in Settings first.', 4200);
      return;
    }
    let backendOrigin;
    try {
      const parsedBackendUrl = new URL(backendUrl);
      const isLocalBackend = ['localhost', '127.0.0.1', '[::1]'].includes(parsedBackendUrl.hostname);
      if (parsedBackendUrl.protocol !== 'https:' && !isLocalBackend) {
        showToast('Cloud OCR requires an HTTPS backend.', 4200);
        return;
      }
      backendOrigin = parsedBackendUrl.href.replace(/\/+$/, '');
    } catch {
      showToast('Enter a valid backend URL in Settings before using cloud OCR.', 4200);
      return;
    }
    try {
      const statusResponse = await fetch(`${backendOrigin}/ocr/status`, { cache: 'no-store' });
      const status = await statusResponse.json().catch(() => ({}));
      if (!statusResponse.ok || !status.enabled) {
        showToast(statusResponse.ok
          ? 'Cloud OCR is not configured on this backend yet.'
          : status.detail || `Could not check cloud OCR status (HTTP ${statusResponse.status}).`, 4500);
        return;
      }
    } catch (err) {
      console.error('Cloud OCR status check failed:', err);
      showToast('Could not check cloud OCR setup. No page was sent.', 4500);
      return;
    }
    if (!window.confirm(MATHPIX_CONSENT_MESSAGE)) return;

    state.isOcrRunning = true;
    $('rescanOcrBtn').disabled = true;
    $('mathpixOcrBtn').disabled = true;
    setOcrProgressUI(true, `Preparing Page ${pageNum} for Mathpix OCR...`, 0.1);
    try {
      const imageData = await window.SunoPDFEngine.renderPageForCloudOcr(pageNum);
      setOcrProgressUI(true, `Sending only Page ${pageNum} for handwriting/math OCR...`, 0.45);
      const response = await fetch(`${backendOrigin}/ocr/mathpix`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ image_data: imageData })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.detail || `Cloud OCR failed (HTTP ${response.status}).`);
      }

      const speechText = mathpixMarkdownToSpeechText(payload.text);
      const sentences = speechText.split(/\n+/).map((line) => line.trim()).filter(Boolean);
      if (!sentences.length) throw new Error('Mathpix did not return readable text for this page.');

      const confidence = Number.isFinite(payload.confidence)
        ? Math.round(payload.confidence * 100)
        : null;
      const lines = sentences.map((text) => ({ text, rects: [], words: [] }));
      const pageData = {
        pageNum,
        lines,
        sentences,
        rawText: sentences.join('\n'),
        isLikelyScanned: true,
        isEmptyOrImageOnly: false,
        fromOcr: true,
        ocrLang: settings.ocrLang || 'eng+hin',
        ocrMode: 'mathpix',
        ocrSource: 'mathpix',
        ocrConfidence: confidence,
        reviewed: false,
        needsReview: true,
        originalMathpixText: payload.text
      };
      state.pagesData.set(pageNum, pageData);
      renderTextPageContent(pageNum, pageData);
      renderPdfPageOverlay(pageNum, pageData);
      if (pageNum === state.currentPage) syncActivePageState(pageNum, 0, 0);

      const cached = await window.SunoStorage.saveOcrCache(
        state.activePdf.id,
        pageNum,
        pageData.ocrLang,
        {
          lines,
          confidence,
          ocrMode: 'mathpix',
          ocrSource: 'mathpix',
          reviewed: false,
          needsReview: true,
          originalMathpixText: payload.text
        },
        'mathpix'
      );
      window.SunoPDFEngine.clearPageCache();
      setOcrProgressUI(false);
      showToast(
        cached
          ? 'Mathpix result saved locally. Review it before listening.'
          : 'Mathpix result received. Review it, but it could not be cached locally.',
        4200
      );
      openOcrReviewModal(pageNum);
    } catch (err) {
      console.error('Mathpix OCR failed:', err);
      setOcrProgressUI(false);
      showToast(err.message || 'Cloud OCR failed.', 5000);
    } finally {
      state.isOcrRunning = false;
      $('rescanOcrBtn').disabled = false;
      $('mathpixOcrBtn').disabled = false;
    }
  }

  function scrollToPage(pageNum, behavior = 'smooth') {
    const safePage = Math.max(1, Math.min(state.numPages, Number(pageNum) || 1));
    const viewMode = state.activePdf && state.activePdf.isDemo
      ? 'text'
      : getReaderViewMode();
    const target = $(viewMode === 'pdf' ? `pdf-card-${safePage}` : `text-page-${safePage}`);
    if (target) {
      target.scrollIntoView({
        behavior,
        block: 'start',
        inline: isMobilePageFlipEnabled() ? 'start' : 'nearest'
      });
    }
  }

  function updateCurrentPageFromHorizontalScroll(scroller) {
    if (!isMobilePageFlipEnabled() || !state.numPages || window.SunoTTS.getState().isPlaying) return;
    const zoomed = document.body.classList.contains('pdf-zoomed');
    const pageWidth = Math.max(1, scroller.clientWidth * (zoomed ? state.focusPdfZoom : 1));
    const pageIndex = zoomed
      ? Math.floor(scroller.scrollLeft / pageWidth)
      : Math.round(scroller.scrollLeft / pageWidth);
    const pageNum = Math.max(
      1,
      Math.min(state.numPages, pageIndex + 1)
    );
    if (pageNum !== state.currentPage) {
      syncActivePageState(pageNum, 0, 0);
    }
  }

  async function loadReaderPage(pageNum, sentenceIdx = 0, autoStartPlay = false) {
    if (!state.activePdf) return;
    const safePage = Math.max(1, Math.min(state.numPages, Number(pageNum) || 1));
    const pd = await ensurePageDataLoaded(safePage);
    syncActivePageState(safePage, sentenceIdx, 0);
    scrollToPage(safePage, autoStartPlay ? 'smooth' : 'auto');

    if (!state.activePdf.isDemo && getReaderViewMode() === 'pdf') {
      await ensurePdfPageRendered(safePage);
    }

    if (pd && pd.isLikelyScanned && !pd.fromOcr) {
      if (autoStartPlay) {
        await triggerOcrForPage(safePage, true);
      }
      return;
    }

    if (autoStartPlay && state.currentSentences.length > 0) {
      highlightWord(safePage, state.activeSentenceIndex, 0, true);
      startReading(state.activeSentenceIndex, 0);
    }
  }

  let lastWordPdfEl = null;
  let lastWordTxtEl = null;
  let lastLineTxtEl = null;

  function countWords(text) {
    const trimmed = String(text || '').trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }

  function formatEstimatedTime(words, speed) {
    const minutes = Math.ceil(words / (ESTIMATED_WORDS_PER_MINUTE * speed));
    if (minutes < 1) return '<1 min';
    if (minutes < 60) return `~${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (hours >= 24) {
      const days = Math.floor(hours / 24);
      const remainingHours = hours % 24;
      return remainingHours ? `~${days} days ${remainingHours} hr` : `~${days} days`;
    }
    return remainingMinutes ? `~${hours} hr ${remainingMinutes} min` : `~${hours} hr`;
  }

  function formatLockScreenTime(time) {
    return time
      .replace(' days', 'd')
      .replace(' day', 'd')
      .replace(' hr', 'h')
      .replace(' min', 'm');
  }

  function getCurrentPageWordsRemaining() {
    if (!state.currentSentences.length) return null;
    let remaining = 0;
    for (let i = state.activeSentenceIndex; i < state.currentSentences.length; i += 1) {
      const words = countWords(state.currentSentences[i]);
      remaining += i === state.activeSentenceIndex
        ? Math.max(0, words - state.activeWordIndex)
        : words;
    }
    return remaining;
  }

  function loadReadingTimeMetadata(pdfId) {
    const pdfEngine = window.SunoPDFEngine;
    if (!pdfEngine.estimateBookWordsPerPage || !pdfEngine.getChapters) return;

    Promise.all([pdfEngine.estimateBookWordsPerPage(), pdfEngine.getChapters()])
      .then(([averageWordsPerPage, chapters]) => {
        if (!state.activePdf || state.activePdf.id !== pdfId) return;
        state.averageWordsPerPage = averageWordsPerPage;
        state.chapters = chapters;
        updateReadingTimeEstimates();
      })
      .catch((err) => {
        console.warn('Reading time estimate could not be loaded:', err);
        updateReadingTimeEstimates();
      });
  }

  function updateReadingTimeEstimates() {
    if (!state.activePdf || !state.numPages) return;

    const settings = window.SunoConfig.getSettings();
    const speed = Math.max(0.5, Number(settings.speed) || 1);
    const currentPageWords = getCurrentPageWordsRemaining();
    const averageWordsPerPage = state.averageWordsPerPage || currentPageWords || 240;
    const wordsLeftOnPage = currentPageWords === null ? averageWordsPerPage : currentPageWords;
    const wordsOnBook = wordsLeftOnPage + averageWordsPerPage * Math.max(0, state.numPages - state.currentPage);
    const nextChapter = state.chapters.find((chapter) => chapter.page > state.currentPage);
    const hasChapterMarkers = state.chapters.length > 0;
    const chapterLabel = nextChapter ? 'Next chapter' : hasChapterMarkers ? 'Chapter end' : 'Chapter';
    const wordsToChapterEnd = nextChapter
      ? wordsLeftOnPage + averageWordsPerPage * Math.max(0, nextChapter.page - state.currentPage - 1)
      : hasChapterMarkers ? wordsOnBook : null;

    const pageTime = formatEstimatedTime(wordsLeftOnPage, speed);
    const chapterTime = wordsToChapterEnd === null ? 'No TOC' : formatEstimatedTime(wordsToChapterEnd, speed);
    const bookTime = formatEstimatedTime(wordsOnBook, speed);

    ['pageTimeInline', 'pageTimeFocus'].forEach((id) => { $(id).textContent = pageTime; });
    ['chapterTimeInline', 'chapterTimeFocus'].forEach((id) => { $(id).textContent = chapterTime; });
    ['bookTimeInline', 'bookTimeFocus'].forEach((id) => { $(id).textContent = bookTime; });
    ['chapterLabelInline', 'chapterLabelFocus'].forEach((id) => { $(id).textContent = chapterLabel; });
    $('readingSpeedFocus').textContent = `${speed}x`;
    $('readingTimeBar').setAttribute(
      'aria-label',
      `Estimated remaining time at ${speed}x: page ${pageTime}, ${chapterLabel.toLowerCase()} ${chapterTime}, book ${bookTime}`
    );
    $('readingTimeInline').setAttribute(
      'aria-label',
      `At ${speed}x speed: page left ${pageTime}, ${chapterLabel.toLowerCase()} ${chapterTime}, book left ${bookTime}`
    );

    const lockSubtitle = [
      `Pg ${formatLockScreenTime(pageTime)}`,
      wordsToChapterEnd === null ? '' : `Ch ${formatLockScreenTime(chapterTime)}`,
      `Bk ${formatLockScreenTime(bookTime)}`
    ].filter(Boolean).join(' • ');
    state.lockSubtitle = lockSubtitle;
    window.SunoTTS.setLockSubtitle(state.lockSubtitle);
  }

  function highlightSentence(idx, scroll = true) {
    const p = state.currentPage;
    state.activeSentenceIndex = idx;
    updateReadingTimeEstimates();

    // On mobile full-screen single-page mode, do NOT yank the page around on every line
    const isMobilePdfFocus =
      window.innerWidth <= 768 &&
      state.focusMode &&
      $('pdfCanvasWrapper').style.display !== 'none';

    if (lastLineTxtEl) {
      lastLineTxtEl.classList.remove('active');
      lastLineTxtEl = null;
    }

    const textEl = document.querySelector(`.sentence[data-page="${p}"][data-idx="${idx}"]`);
    if (textEl) {
      textEl.classList.add('active');
      lastLineTxtEl = textEl;
      if (scroll && !isMobilePdfFocus && $('readerTextContainer').style.display !== 'none') {
        textEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }

    if (scroll && !isMobilePdfFocus && $('pdfCanvasWrapper').style.display !== 'none') {
      const pdfLine = document.querySelector(`.pdf-line-box[data-page="${p}"][data-idx="${idx}"]`);
      if (pdfLine) {
        pdfLine.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }

    if (state.activePdf) {
      window.SunoStorage.saveProgress(state.activePdf.id, {
        page: p,
        sentence: idx,
        totalPages: state.numPages
      });
    }
  }

  function highlightWord(pageNum, lineIdx, wordIdx) {
    state.activeWordIndex = wordIdx;
    updateReadingTimeEstimates();

    // O(1) instant swap — zero querySelectorAll lag on mobile!
    if (lastWordPdfEl) {
      lastWordPdfEl.classList.remove('active');
      lastWordPdfEl = null;
    }
    if (lastWordTxtEl) {
      lastWordTxtEl.classList.remove('active');
      lastWordTxtEl = null;
    }

    const wPdf = document.querySelector(`.pdf-word-box[data-page="${pageNum}"][data-idx="${lineIdx}"][data-widx="${wordIdx}"]`);
    if (wPdf) {
      wPdf.classList.add('active');
      lastWordPdfEl = wPdf;
    }

    const wTxt = document.querySelector(`.word-span[data-page="${pageNum}"][data-idx="${lineIdx}"][data-widx="${wordIdx}"]`);
    if (wTxt) {
      wTxt.classList.add('active');
      lastWordTxtEl = wTxt;
    }
  }

  /**
   * Find the next page that actually contains readable book text,
   * automatically skipping blank, watermark-only, or image-only pages!
   */
  async function findNextReadablePage(afterPage) {
    for (let p = afterPage + 1; p <= state.numPages; p++) {
      const pd = await ensurePageDataLoaded(p);
      if (!pd) continue;
      if (pd.sentences && pd.sentences.length > 0) return p;
      // Only stop on an unscanned page if the whole book is a scanned photo PDF
      if (state.isScannedBook && pd.isLikelyScanned && !pd.fromOcr) return p;
    }
    return null;
  }

  /**
   * Silently prefetch next readable page's text & MP3 audio while current page is playing,
   * skipping image/blank/watermark pages so transitions stay INSTANT!
   */
  async function prefetchNextPage(fromPageNum) {
    if (!state.activePdf || fromPageNum >= state.numPages) return;
    try {
      const nextPage = await findNextReadablePage(fromPageNum);
      if (!nextPage) return;
      const pd = await ensurePageDataLoaded(nextPage);
      if (!state.activePdf.isDemo && getReaderViewMode() === 'pdf') {
        ensurePdfPageRendered(nextPage);
      }
      if (pd && pd.sentences && pd.sentences.length) {
        window.SunoTTS.prefetchPageAudio(pd.sentences);
      }
    } catch (e) {}
  }

  /**
   * Fast one-time background scanner ONLY for genuinely scanned/photo PDFs.
   * For normal text ebooks (like Atomic Habits), skips full-page images/diagrams automatically!
   */
  async function scanWholePdfInBackground(startPage) {
    if (!state.activePdf || state.activePdf.isDemo) return;
    if (!state.isScannedBook) return; // Don't waste OCR time on images inside normal text ebooks!
    const myToken = state.batchScanToken;
    const settings = window.SunoConfig.getSettings();
    const lang = settings.ocrLang || 'eng+hin';
    const ocrMode = settings.ocrMode || 'print';
    const total = state.numPages;

    // Order: startPage, then forward to end, then earlier pages
    const order = [];
    for (let p = startPage; p <= total; p++) order.push(p);
    for (let p = 1; p < startPage; p++) order.push(p);

    // Quick pass: detect which pages actually need OCR (already cached/text pages skip instantly!)
    const needsOcr = [];
    for (const p of order) {
      if (myToken !== state.batchScanToken) return;
      const pd = await ensurePageDataLoaded(p);
      if (pd && pd.isLikelyScanned && !pd.fromOcr) {
        needsOcr.push(p);
      }
    }

    if (!needsOcr.length) return;
    if (myToken !== state.batchScanToken) return;

    state.isOcrRunning = true;
    let doneCount = 0;
    const scanTotal = needsOcr.length;
    setOcrProgressUI(true, `Scanning PDF once (0/${scanTotal} pages)...`, 0.02);

    for (const p of needsOcr) {
      if (myToken !== state.batchScanToken) break;
      try {
        // Yield briefly so scrolling & audio playback stay smooth
        await new Promise((r) => setTimeout(r, 20));
        const ocrData = await window.SunoPDFEngine.runOcrOnPage(
          p,
          lang,
          ({ progress }) => {
            if (myToken !== state.batchScanToken) return;
            const overall = (doneCount + (progress || 0)) / scanTotal;
            setOcrProgressUI(true, `Fast scanning PDF: Page ${p} (${doneCount + 1}/${scanTotal})...`, overall);
          },
          ocrMode
        );

        if (myToken !== state.batchScanToken) break;
        state.pagesData.set(p, ocrData);
        renderTextPageContent(p, ocrData);
        renderPdfPageOverlay(p, ocrData);

        if (state.currentPage === p) {
          syncActivePageState(p, state.activeSentenceIndex, state.activeWordIndex);
        }
        // If user is currently listening to p - 1, prefetch this freshly scanned page's audio!
        if (window.SunoTTS.getState().isPlaying && state.currentPage === p - 1 && ocrData.sentences.length) {
          window.SunoTTS.prefetchPageAudio(ocrData.sentences);
        }
      } catch (err) {
        console.warn(`Background OCR skipped page ${p}:`, err);
      }
      doneCount += 1;
    }

    if (myToken === state.batchScanToken) {
      state.isOcrRunning = false;
      setOcrProgressUI(false);
      showToast(`Full PDF scan complete (${scanTotal} pages cached offline)! ✅`, 3200);
    }
  }

  function startReading(startIdx, startWordIdx = 0) {
    if (!state.activePdf || !state.currentSentences.length) {
      if (state.currentPageData && state.currentPageData.isLikelyScanned && !state.currentPageData.fromOcr) {
        triggerOcrForPage(state.currentPage, true);
        return;
      }
      showToast('No readable text on this page.');
      return;
    }
    updateReadingTimeEstimates();
    window.SunoTTS.play(state.currentSentences, startIdx, {
      title: state.activePdf.title,
      pageNum: state.currentPage,
      totalPages: state.numPages,
      lockSubtitle: state.lockSubtitle
    }, startWordIdx);
  }

  function updateBookmarkButton() {
    if (!state.activePdf) return;
    const prog = window.SunoStorage.getProgress(state.activePdf.id);
    const hasBm = (prog.bookmarks || []).some((b) => b.page === state.currentPage);
    $('readerBookmarkBtn').textContent = hasBm ? '★' : '☆';
  }

  /* ---- Player UI Sync ---- */
  function syncPlayerControls() {
    const settings = window.SunoConfig.getSettings();
    $('toggleNaturalBtn').classList.toggle('active', settings.voiceEngine === 'natural');
    $('toggleDeviceBtn').classList.toggle('active', settings.voiceEngine === 'device');
    $('speedCycleBtn').textContent = `${Number(settings.speed).toFixed(2).replace(/\.?0+$/, '')}x`;
  }

  function setupTTSCallbacks() {
    window.SunoTTS.setCallbacks({
      onSentenceChange: (idx) => {
        highlightSentence(idx, true);
      },
      onWordChange: (lineIdx, wordIdx) => {
        highlightWord(state.currentPage, lineIdx, wordIdx);
      },
      onPlaybackReady: () => {
        // Immediately prefetch NEXT page audio + canvas while current page plays!
        prefetchNextPage(state.currentPage);
      },
      onStatus: (text) => {
        $('playerStatus').textContent = text;
      },
      onError: (msg) => {
        showToast(msg, 4200);
      },
      onStateChange: ({ isPlaying, isPaused, sleepEndAt, sleepOnPageEnd }) => {
        $('playPauseBtn').textContent = isPlaying && !isPaused ? '⏸' : '▶';
        if (sleepOnPageEnd) {
          $('sleepTimerBtn').textContent = '⏱ Page';
        } else if (sleepEndAt > Date.now()) {
          const minsLeft = Math.max(1, Math.ceil((sleepEndAt - Date.now()) / 60000));
          $('sleepTimerBtn').textContent = `⏱ ${minsLeft}m`;
        } else {
          $('sleepTimerBtn').textContent = '⏱ Off';
        }
        if (isPlaying && !isPaused) {
          scheduleAutoHideControls();
        } else {
          clearAutoHideTimer();
          if (state.focusMode && !isPlaying) setFocusMode(false);
        }
      },
      onPageEnded: async () => {
        const settings = window.SunoConfig.getSettings();
        if (settings.autoNextPage && state.currentPage < state.numPages) {
          // Fast synchronous path if next page is already in RAM (critical for screen-off playback!)
          let fastNext = null;
          for (let p = state.currentPage + 1; p <= state.numPages; p++) {
            const cached = state.pagesData.get(p);
            if (!cached) break;
            if (cached.sentences && cached.sentences.length > 0) {
              fastNext = p;
              break;
            }
          }
          if (fastNext) {
            const pd = state.pagesData.get(fastNext);
            syncActivePageState(fastNext, 0, 0);
            // Trigger play SYNCHRONOUSLY inside audioEl.onended so mobile OS keeps background audio alive!
            window.SunoTTS.play(pd.sentences, 0, {
              title: state.activePdf.title,
              pageNum: fastNext,
              totalPages: state.numPages,
              lockSubtitle: state.lockSubtitle
            }, 0);
            if (!document.hidden) {
              scrollToPage(fastNext, 'smooth');
              highlightWord(fastNext, 0, 0);
            }
            if (!state.activePdf.isDemo && getReaderViewMode() === 'pdf') {
              ensurePdfPageRendered(fastNext);
            }
            return;
          }

          const nextReadable = await findNextReadablePage(state.currentPage);
          if (nextReadable) {
            if (nextReadable > state.currentPage + 1) {
              showToast(`Skipped image/empty page → Page ${nextReadable}`, 1800);
            }
            loadReaderPage(nextReadable, 0, true);
          } else {
            window.SunoTTS.stop();
            showToast('Finished reading book! 🎉');
          }
        } else {
          window.SunoTTS.stop();
          showToast('Finished reading page.');
        }
      }
    });
  }

  /* ---- Settings ---- */
  async function populateVoiceOptions() {
    const settings = window.SunoConfig.getSettings();
    const select = $('settingVoiceMode');
    const voices = await window.SunoTTS.fetchAvailableVoices(settings.ttsBackendUrl);

    select.innerHTML = '<option value="auto">Auto-Detect (Hindi + English Mix + Indian Scripts)</option>';
    const groups = {};
    voices.forEach((v) => {
      const g = v.group || 'Other';
      if (!groups[g]) groups[g] = [];
      groups[g].push(v);
    });

    Object.keys(groups).forEach((groupName) => {
      const optgroup = document.createElement('optgroup');
      optgroup.label = groupName;
      groups[groupName].forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.textContent = v.name;
        optgroup.appendChild(opt);
      });
      select.appendChild(optgroup);
    });

    select.value = settings.voiceMode || 'auto';
  }

  function loadSettingsToUI() {
    const s = window.SunoConfig.getSettings();
    applyTheme(s.theme);
    $('settingVoiceEngine').value = s.voiceEngine;
    $('settingNaturalMode').value = s.naturalPlaybackMode;
    $('settingVoiceMode').value = s.voiceMode;
    $('settingHiVoice').value = s.hiVoice;
    $('settingEnVoice').value = s.enVoice;
    $('settingSpeed').value = String(s.speed);
    $('settingAutoNext').value = String(s.autoNextPage);
    $('settingOcrLang').value = s.ocrLang || 'eng+hin';
    $('settingOcrMode').value = s.ocrMode || 'print';
    $('settingSmartFilter').value = String(s.smartFilter !== false);
    $('settingAutoHideSec').value = String(s.autoHideControlsSec !== undefined ? s.autoHideControlsSec : 5);
    $('settingBackendUrl').value = s.ttsBackendUrl;
    syncPlayerControls();
  }

  async function testBackend() {
    const url = $('settingBackendUrl').value.trim();
    const dot = $('backendStatusDot');
    const label = $('backendStatusText');
    dot.className = 'status-dot';
    label.innerHTML = '<span class="status-dot"></span>Testing connection (free server may take ~30s to wake)...';

    const res = await window.SunoTTS.checkBackendHealth(url);
    if (res.ok) {
      label.innerHTML = '<span class="status-dot ok"></span>Connected! Natural Edge Voices ready.';
      populateVoiceOptions();
      showToast('Natural Voice backend connected! ✅');
    } else {
      label.innerHTML = `<span class="status-dot err"></span>Unreachable: ${escapeHtml(res.error)}`;
      showToast('Could not reach voice server. Device Voice works offline.', 3800);
    }
  }

  /* ---- Events ---- */
  function bindEvents() {
    // Bottom nav
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Theme toggle
    $('themeToggleBtn').addEventListener('click', () => {
      const current = window.SunoConfig.getSettings().theme;
      const next = current === 'light' ? 'dark' : 'light';
      window.SunoConfig.saveSettings({ theme: next });
      applyTheme(next);
    });

    // Upload modal open/close
    $('openUploadBtn').addEventListener('click', () => openModal('uploadModal'));
    $('emptyUploadBtn').addEventListener('click', () => openModal('uploadModal'));
    const demoBtn = $('tryDemoBtn');
    if (demoBtn) demoBtn.addEventListener('click', openDemoDoc);
    $('goToLibraryBtn').addEventListener('click', () => switchView('library'));

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.remove('open');
      });
    });

    // Storage destination picker
    const destHints = {
      device: 'Saved only on this device. Cloud sync is disabled for privacy.'
    };
    document.querySelectorAll('#destGrid .dest-option').forEach((opt) => {
      opt.addEventListener('click', () => {
        document.querySelectorAll('#destGrid .dest-option').forEach((o) => o.classList.remove('selected'));
        opt.classList.add('selected');
        state.uploadDest = opt.dataset.dest;
        $('destHint').textContent = destHints[state.uploadDest] || '';
      });
    });

    // Auto-fill title from chosen PDF filename
    $('pdfFileInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file && !$('pdfTitleInput').value.trim()) {
        $('pdfTitleInput').value = file.name.replace(/\.pdf$/i, '');
      }
    });

    // Upload submit
    $('uploadForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = $('pdfFileInput').files[0];
      if (!file) return;

      const btn = $('uploadSubmitBtn');
      btn.disabled = true;
      btn.textContent = 'Saving PDF...';

      try {
        await window.SunoStorage.savePdf(file, {
          destination: state.uploadDest,
          title: $('pdfTitleInput').value.trim(),
          folder: $('pdfFolderInput').value.trim() || 'General'
        });
        $('uploadForm').reset();
        $('pdfFolderInput').value = 'General';
        closeModal('uploadModal');
        showToast('PDF saved to library! 📚');
        refreshLibrary();
      } catch (err) {
        showToast(err.message || 'Upload failed.', 4200);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save & Add PDF';
      }
    });

    // Library search & refresh
    $('librarySearch').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderPdfList();
    });
    $('librarySort').addEventListener('change', (e) => {
      state.librarySort = e.target.value;
      renderPdfList();
    });
    $('refreshLibraryBtn').addEventListener('click', refreshLibrary);

    // Reader page navigation
    $('prevPageBtn').addEventListener('click', () => {
      if (state.currentPage > 1) {
        const wasPlaying = window.SunoTTS.getState().isPlaying;
        loadReaderPage(state.currentPage - 1, 0, wasPlaying);
      }
    });
    $('nextPageBtn').addEventListener('click', () => {
      if (state.currentPage < state.numPages) {
        const wasPlaying = window.SunoTTS.getState().isPlaying;
        loadReaderPage(state.currentPage + 1, 0, wasPlaying);
      }
    });
    $('pageNumberInput').addEventListener('change', (e) => {
      const target = Math.max(1, Math.min(state.numPages, Number(e.target.value) || 1));
      const wasPlaying = window.SunoTTS.getState().isPlaying;
      loadReaderPage(target, 0, wasPlaying);
    });
    const onMobilePageScroll = (event) => updateCurrentPageFromHorizontalScroll(event.currentTarget);
    $('pdfCanvasWrapper').addEventListener('scroll', onMobilePageScroll, { passive: true });
    $('readerTextContainer').addEventListener('scroll', onMobilePageScroll, { passive: true });

    // Bookmarks
    $('readerBookmarkBtn').addEventListener('click', () => {
      if (!state.activePdf) return;
      const snippet = state.currentSentences[state.activeSentenceIndex] || `Page ${state.currentPage}`;
      const { added } = window.SunoStorage.toggleBookmark(
        state.activePdf.id,
        state.currentPage,
        state.activeSentenceIndex,
        snippet
      );
      updateBookmarkButton();
      showToast(added ? `Bookmarked page ${state.currentPage} ★` : 'Bookmark removed');
    });

    $('readerBookmarksListBtn').addEventListener('click', () => {
      if (!state.activePdf) return;
      const prog = window.SunoStorage.getProgress(state.activePdf.id);
      const bms = prog.bookmarks || [];
      const container = $('bookmarksContainer');
      if (!bms.length) {
        container.innerHTML = '<div class="hint" style="text-align:center; padding:16px;">No bookmarks yet. Tap ☆ to save a page.</div>';
      } else {
        container.innerHTML = '';
        bms.forEach((bm) => {
          const div = document.createElement('div');
          div.className = 'bm-item';
          div.innerHTML = `
            <div>
              <strong>Page ${bm.page}</strong>
              <div class="hint" style="margin-top:2px;">${escapeHtml(bm.label)}</div>
            </div>
            <span>›</span>
          `;
          div.onclick = () => {
            closeModal('bookmarksModal');
            loadReaderPage(bm.page, bm.sentence || 0, false);
          };
          container.appendChild(div);
        });
      }
      openModal('bookmarksModal');
    });

    // Search inside PDF
    $('readerSearchBtn').addEventListener('click', () => openModal('searchModal'));
    $('pdfSearchForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = $('pdfSearchInput').value.trim();
      const resBox = $('pdfSearchResults');
      resBox.innerHTML = '<div class="hint" style="padding:10px;">Searching...</div>';
      let matches = [];
      if (state.activePdf && state.activePdf.isDemo) {
        const needle = q.toLowerCase();
        state.activePdf.pages.forEach((sents, pIdx) => {
          sents.forEach((s, sIdx) => {
            if (s.toLowerCase().includes(needle)) {
              matches.push({ page: pIdx + 1, sentence: sIdx, snippet: s });
            }
          });
        });
      } else {
        matches = await window.SunoPDFEngine.searchText(q);
      }
      if (!matches.length) {
        resBox.innerHTML = '<div class="hint" style="padding:10px;">No matches found.</div>';
        return;
      }
      resBox.innerHTML = '';
      matches.forEach((m) => {
        const div = document.createElement('div');
        div.className = 'bm-item';
        div.innerHTML = `
          <div>
            <strong>Page ${m.page}</strong>
            <div class="hint" style="margin-top:2px;">${escapeHtml(m.snippet.slice(0, 100))}</div>
          </div>
          <span>›</span>
        `;
        div.onclick = () => {
          closeModal('searchModal');
          loadReaderPage(m.page, m.sentence, false);
        };
        resBox.appendChild(div);
      });
    });

    // Player controls
    $('playPauseBtn').addEventListener('click', async () => {
      if (!state.activePdf) return;
      if (!state.currentSentences.length) {
        const pd = await ensurePageDataLoaded(state.currentPage);
        syncActivePageState(state.currentPage, 0, 0);
        if (pd && pd.isLikelyScanned && !pd.fromOcr) {
          await triggerOcrForPage(state.currentPage, true);
          return;
        }
      }
      window.SunoTTS.togglePlayPause(state.currentSentences, state.activeSentenceIndex, {
        title: state.activePdf.title,
        pageNum: state.currentPage,
        totalPages: state.numPages,
        lockSubtitle: state.lockSubtitle
      }, state.activeWordIndex);
    });
    $('prevSentenceBtn').addEventListener('click', () => window.SunoTTS.prevSentence());
    $('nextSentenceBtn').addEventListener('click', () => window.SunoTTS.nextSentence());

    $('toggleNaturalBtn').addEventListener('click', () => {
      window.SunoConfig.saveSettings({ voiceEngine: 'natural' });
      syncPlayerControls();
      $('settingVoiceEngine').value = 'natural';
      if (window.SunoTTS.getState().isPlaying) {
        startReading(state.activeSentenceIndex);
      }
      showToast('Switched to Natural Voice (Edge AI MP3)');
    });

    $('toggleDeviceBtn').addEventListener('click', () => {
      window.SunoConfig.saveSettings({ voiceEngine: 'device' });
      syncPlayerControls();
      $('settingVoiceEngine').value = 'device';
      if (window.SunoTTS.getState().isPlaying) {
        startReading(state.activeSentenceIndex);
      }
      showToast('Switched to Device Voice (Offline / Robotic)');
    });

    $('speedCycleBtn').addEventListener('click', () => {
      const cur = Number(window.SunoConfig.getSettings().speed) || 1.0;
      const idx = SPEED_STEPS.findIndex((s) => s >= cur - 0.01);
      const next = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
      window.SunoConfig.saveSettings({ speed: next });
      $('settingSpeed').value = String(next);
      syncPlayerControls();
      updateReadingTimeEstimates();
      if (window.SunoTTS.getState().isPlaying) {
        startReading(state.activeSentenceIndex);
      }
    });

    $('sleepTimerBtn').addEventListener('click', () => openModal('sleepModal'));
    document.querySelectorAll('#sleepModal [data-sleep]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.sleep;
        window.SunoTTS.setSleepTimer(mode);
        closeModal('sleepModal');
        showToast(mode === 'off' ? 'Sleep timer turned off' : mode === 'page' ? 'Will stop at end of page' : `Sleep timer set: ${mode} min`);
      });
    });

    // PDF View / Text View toggle & manual OCR trigger
    $('viewPdfModeBtn').addEventListener('click', async () => {
      saveReaderViewMode('pdf');
      syncReaderViewModeUI();
      if (state.activePdf && !state.activePdf.isDemo) {
        await ensurePdfPageRendered(state.currentPage);
        scrollToPage(state.currentPage, 'auto');
        highlightSentence(state.activeSentenceIndex, false);
        highlightWord(state.currentPage, state.activeSentenceIndex, state.activeWordIndex, false);
      }
    });
    $('viewTextModeBtn').addEventListener('click', () => {
      saveReaderViewMode('text');
      syncReaderViewModeUI();
      scrollToPage(state.currentPage, 'auto');
      highlightSentence(state.activeSentenceIndex, false);
      highlightWord(state.currentPage, state.activeSentenceIndex, state.activeWordIndex, false);
    });
    $('rescanOcrBtn').addEventListener('click', () => triggerOcrForPage(state.currentPage, false));
    $('mathpixOcrBtn').addEventListener('click', () => triggerMathpixOcrForPage(state.currentPage));
    $('reviewOcrBtn').addEventListener('click', () => openOcrReviewModal(state.currentPage));
    $('saveOcrReviewBtn').addEventListener('click', saveReviewedOcrText);

    // Re-fit rendered PDF pages cleanly when rotating phone / resizing browser
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        syncReaderViewModeUI();
        if (
          state.view === 'reader' &&
          state.activePdf &&
          !state.activePdf.isDemo &&
          getReaderViewMode() === 'pdf'
        ) {
          const cur = state.currentPage;
          state.renderedPages.clear();
          ensurePdfPageRendered(cur);
        }
      }, 240);
    });

    // Settings persistence
    const saveVoiceAndBackend = () => {
      const previousSettings = window.SunoConfig.getSettings();
      const prevSmartFilter = previousSettings.smartFilter !== false;
      const prevOcrMode = previousSettings.ocrMode || 'print';
      const nextSmartFilter = $('settingSmartFilter').value === 'true';
      const nextOcrMode = $('settingOcrMode').value || 'print';

      window.SunoConfig.saveSettings({
        voiceEngine: $('settingVoiceEngine').value,
        naturalPlaybackMode: $('settingNaturalMode').value,
        voiceMode: $('settingVoiceMode').value,
        hiVoice: $('settingHiVoice').value,
        enVoice: $('settingEnVoice').value,
        speed: Number($('settingSpeed').value) || 1.0,
        autoNextPage: $('settingAutoNext').value === 'true',
        ocrLang: $('settingOcrLang').value || 'eng+hin',
        ocrMode: nextOcrMode,
        smartFilter: nextSmartFilter,
        autoHideControlsSec: Number($('settingAutoHideSec').value) || 0,
        ttsBackendUrl: $('settingBackendUrl').value
      });
      syncPlayerControls();
      updateReadingTimeEstimates();
      scheduleAutoHideControls();

      // Reload overlays immediately if user toggled Smart Skip while a PDF is open
      if (prevSmartFilter !== nextSmartFilter && state.activePdf && !state.activePdf.isDemo) {
        window.SunoPDFEngine.clearPageCache();
        state.pagesData.clear();
        const cur = state.currentPage;
        ensurePageDataLoaded(cur).then((pd) => {
          renderPdfPageOverlay(cur, pd);
          renderTextPageContent(cur, pd);
          syncActivePageState(cur, 0, 0);
        });
      }
      showToast(
        prevOcrMode !== nextOcrMode && state.activePdf
          ? 'OCR mode saved. Reopen this PDF to rescan with the new mode.'
          : 'Settings saved! ✅',
        3800
      );
    };

    $('saveSettingsBtn').addEventListener('click', saveVoiceAndBackend);
    [
      'settingVoiceEngine', 'settingNaturalMode', 'settingVoiceMode',
      'settingHiVoice', 'settingEnVoice', 'settingSpeed', 'settingAutoNext',
      'settingOcrLang', 'settingOcrMode', 'settingSmartFilter', 'settingAutoHideSec'
    ].forEach((id) => {
      $(id).addEventListener('change', saveVoiceAndBackend);
    });

    $('testBackendBtn').addEventListener('click', () => {
      saveVoiceAndBackend();
      testBackend();
    });

    // Smart App Install Flow (1-tap Android/Desktop Chrome + iPhone Safari guide)
    let deferredInstallPrompt = null;
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const isNativeApp =
      typeof window.Capacitor?.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform();

    const triggerInstall = async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          showToast('SunoPDF App installed! 🎉');
          $('installAppBtn').style.display = 'none';
          $('settingsInstallBtn').style.display = 'none';
        }
        deferredInstallPrompt = null;
      } else {
        openModal('installModal');
      }
    };

    if (isNativeApp) {
      $('installAppBtn').style.display = 'none';
      $('installSettingsCard').style.display = 'none';
    } else if (!isStandalone) {
      $('installAppBtn').style.display = 'inline-flex';
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        $('installAppBtn').style.display = 'inline-flex';
      });
      window.addEventListener('appinstalled', () => {
        showToast('SunoPDF App installed on your device! 🎉');
        $('installAppBtn').style.display = 'none';
        $('settingsInstallBtn').style.display = 'none';
        deferredInstallPrompt = null;
      });
    } else {
      $('settingsInstallBtn').style.display = 'none';
    }

    if (!isNativeApp) {
      $('installAppBtn').addEventListener('click', triggerInstall);
      $('settingsInstallBtn').addEventListener('click', triggerInstall);
    }

    // Floating Focus / Full-PDF Toggle Button
    $('focusToggleFab').addEventListener('click', () => {
      const next = !state.focusMode;
      setFocusMode(next);
      if (!next) {
        scheduleAutoHideControls();
      } else {
        clearAutoHideTimer();
      }
    });
    $('readingTimeCloseBtn').addEventListener('click', () => {
      clearReadingTimeHideTimer();
      setReadingTimePanelHidden(true);
    });
    $('readingTimeRestoreBtn').addEventListener('click', () => {
      setReadingTimePanelHidden(false);
    });
    $('readerFontDownBtn').addEventListener('click', () => changeFocusFontScale(-0.1));
    $('readerFontUpBtn').addEventListener('click', () => changeFocusFontScale(0.1));
    $('readerPdfZoomDownBtn').addEventListener('click', () => changeFocusPdfZoom(-0.25));
    $('readerPdfZoomUpBtn').addEventListener('click', () => changeFocusPdfZoom(0.25));
    $('pageTurnModeBtn').addEventListener('click', () => {
      const current = window.SunoConfig.getSettings().mobilePageTurnMode || 'horizontal';
      const next = current === 'horizontal' ? 'vertical' : 'horizontal';
      window.SunoConfig.saveSettings({ mobilePageTurnMode: next });
      syncReaderViewModeUI();
      requestAnimationFrame(() => scrollToPage(state.currentPage, 'auto'));
      showToast(next === 'horizontal' ? 'Swipe left or right to turn pages.' : 'Vertical page scrolling enabled.');
    });
    $('focusReaderModeToggle').addEventListener('click', () => {
      const isTextView = getReaderViewMode() === 'text';
      $(isTextView ? 'viewPdfModeBtn' : 'viewTextModeBtn').click();
    });

    // Dictionary modal buttons & text-selection floating pill
    $('dictSpeakBtn').addEventListener('click', () => speakSingleWord(dictCurrentWord));
    $('dictReadFromHereBtn').addEventListener('click', () => {
      if (dictCurrentLocation) {
        const { pageNum, lineIdx, wordIdx } = dictCurrentLocation;
        closeModal('dictionaryModal');
        jumpAndReadFrom(pageNum, lineIdx, wordIdx);
      }
    });
    $('selectionMeaningFab').addEventListener('click', () => {
      if (pendingSelectedText) {
        openWordMeaning(pendingSelectedText);
      }
    });

    const handleSelectionCheck = () => {
      if (state.view !== 'reader') {
        $('selectionMeaningFab').classList.remove('visible');
        return;
      }
      const sel = window.getSelection ? cleanLookupWord(String(window.getSelection())) : '';
      if (sel && sel.length >= 2 && sel.length <= 60) {
        pendingSelectedText = sel;
        $('selectionMeaningFab').textContent = `📖 Meaning: ${sel.length > 14 ? sel.slice(0, 14) + '…' : sel}`;
        $('selectionMeaningFab').classList.add('visible');
      } else {
        pendingSelectedText = '';
        $('selectionMeaningFab').classList.remove('visible');
      }
    };
    document.addEventListener('selectionchange', handleSelectionCheck);

    // Reset auto-hide countdown when user interacts with player or header
    ['pointerdown', 'touchstart', 'click'].forEach((evName) => {
      $('playerBar').addEventListener(evName, () => {
        if (!state.focusMode) scheduleAutoHideControls();
      }, { passive: true });
      document.querySelector('.app-header').addEventListener(evName, () => {
        if (!state.focusMode) scheduleAutoHideControls();
      }, { passive: true });
    });
  }

  function syncPlayerBarHeightVar() {
    const bar = $('playerBar');
    if (!bar) return;
    const h = Math.round(bar.getBoundingClientRect().height || 0);
    if (h > 40) {
      document.documentElement.style.setProperty('--actual-player-h', `${h}px`);
    }
  }

  /* ---- Init ---- */
  function init() {
    loadSettingsToUI();
    setupTTSCallbacks();
    bindEvents();
    populateVoiceOptions();
    refreshLibrary();
    syncPlayerBarHeightVar();
    if ('ResizeObserver' in window && $('playerBar')) {
      new ResizeObserver(syncPlayerBarHeightVar).observe($('playerBar'));
    }
    window.addEventListener('resize', syncPlayerBarHeightVar);
    // Silently wake/warm the voice server right when the app opens!
    if (window.SunoTTS && typeof window.SunoTTS.warmUpBackend === 'function') {
      window.SunoTTS.warmUpBackend();
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
