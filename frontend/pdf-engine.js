/**
 * SunoPDF — PDF Engine: Visual Page Renderer + Exact Line BBox + Hindi/English OCR
 *
 * Features:
 *  - Renders real PDF pages onto HiDPI <canvas> (Edge-style visual reading!)
 *  - Extracts exact visual lines with normalized percentage bounding boxes ({x, y, w, h})
 *  - Auto-runs free browser OCR (Tesseract.js v5, `eng+hin` / multi-language) on scanned/photo PDFs
 *  - Caches OCR output in IndexedDB so revisiting scanned pages is instant
 */
(function (window) {
  'use strict';

  const PDFJS_WORKER_URL = new URL('./vendor/pdfjs/pdf.worker.min.mjs', document.baseURI).href;

  let activeDoc = null;
  let activePdfId = null;
  let pageDataCache = new Map();
  let renderTasks = new Map(); // pageNum -> active PDF.js render task

  // Reuse Tesseract worker across pages so traineddata downloads only once
  let ocrWorker = null;
  let ocrWorkerLang = null;
  let activeOcrProgressCb = null;

  function ensureWorker() {
    if (typeof pdfjsLib !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    }
  }

  /**
   * Gentle anti-aliased grayscale pass for OCR.
   * IMPORTANT: Do NOT aggressively threshold to pure black/white — thin Hindi Devanagari
   * matras (ि, ी, ु, ू, े, ै, ं, ँ) and top bars vanish under hard thresholding!
   */
  function enhanceCanvasForFastOcr(ctx, width, height) {
    try {
      const imgData = ctx.getImageData(0, 0, width, height);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        // Only brighten near-white paper background; keep ink & anti-aliased matra edges intact
        const v = lum > 232 ? 255 : Math.max(0, Math.min(255, Math.round((lum - 18) * 1.08)));
        d[i] = v;
        d[i + 1] = v;
        d[i + 2] = v;
      }
      ctx.putImageData(imgData, 0, 0);
    } catch (e) {}
  }

  const DEVANAGARI_COMBINING_START_RE = /^[\u0900-\u0903\u093A-\u094F\u0951-\u0957\u0962-\u0963]/;
  const DEVANAGARI_HALANT_END_RE = /\u094D$/;

  /**
   * Normalize extracted / OCR Hindi text so edge-tts & device TTS pronounce every word naturally:
   *  - NFC normalize (combines nukta letters क़, ख़, ज़, ड़, ढ़, फ़)
   *  - Remove stray spaces inside Devanagari words (before matras/halant/anusvara, after halant)
   *  - Fix visual-order short-i matra (िक -> कि) produced by some Hindi PDFs
   *  - Convert OCR pipe `|` after Devanagari into Hindi purna viram `।` for natural pauses
   */
  function normalizeHindiText(raw) {
    if (!raw) return '';
    let s = String(raw).normalize('NFC');
    if (!/[\u0900-\u097F]/.test(s)) {
      return s.replace(/\s+/g, ' ').trim();
    }
    s = s
      // 1. Fix visual-order short-i matra (ि) stuck BEFORE a consonant at word start FIRST (िक -> कि, िमत्र -> मित्र)!
      .replace(/(^|[\s([{"'“‘।,])\u093F([\u0915-\u0939](?:\u093C)?)/g, '$1$2\u093F')
      // 2. Then remove accidental spaces inserted before combining matras/anusvara/halant
      .replace(/\s+([\u0900-\u0903\u093A-\u094F\u0951-\u0957\u0962-\u0963])/g, '$1')
      .replace(/\u094D\s+/g, '\u094D')
      // 3. OCR often reads Hindi danda `।` as ASCII `|` between/after Devanagari words
      .replace(/([\u0900-\u097F])\s*\|/g, '$1।')
      .replace(/\|(?=\s|$)/g, '।')
      .replace(/--+/g, '—')
      .replace(/\s+/g, ' ')
      .trim();
    return s;
  }

  function cancelAllRenders() {
    renderTasks.forEach((task) => {
      try { task.cancel(); } catch (e) {}
    });
    renderTasks.clear();
  }

  async function openDocument(arrayBuffer, pdfId) {
    ensureWorker();
    if (typeof pdfjsLib === 'undefined') {
      throw new Error('PDF.js library failed to load. Check internet connection.');
    }
    cancelAllRenders();
    if (activeDoc) {
      try { await activeDoc.destroy(); } catch (e) {}
      activeDoc = null;
    }
    pageDataCache.clear();
    activePdfId = pdfId || null;

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) });
    activeDoc = await loadingTask.promise;
    let defaultAspect = 1.414; // A4 fallback
    try {
      const p1 = await activeDoc.getPage(1);
      const vp = p1.getViewport({ scale: 1.0 });
      if (vp.width > 0) defaultAspect = vp.height / vp.width;
    } catch (e) {}
    return {
      numPages: activeDoc.numPages,
      defaultAspect
    };
  }

  function getNumPages() {
    return activeDoc ? activeDoc.numPages : 0;
  }

  function findNonWhitePixelBounds(ctx, width, height) {
    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y * width + x) * 4;
        if (data[index + 3] && (data[index] < 248 || data[index + 1] < 248 || data[index + 2] < 248)) {
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
        }
      }
    }

    return maxX < minX || maxY < minY
      ? null
      : { minX, minY, maxX: maxX + 1, maxY: maxY + 1, imageData };
  }

  function expandBoundsToMinimum(start, end, total, minimumSize) {
    const size = end - start;
    if (size >= minimumSize) return { start, end };

    const center = (start + end) / 2;
    let expandedStart = Math.max(0, Math.floor(center - minimumSize / 2));
    let expandedEnd = Math.min(total, expandedStart + minimumSize);
    expandedStart = Math.max(0, expandedEnd - minimumSize);
    return { start: expandedStart, end: expandedEnd };
  }

  /**
   * Render a PDF page onto a visible <canvas>, optionally trimming mobile whitespace.
   * Safe for multi-page continuous scrolling (tracks render tasks per page).
   */
  async function renderPageToCanvas(pageNum, canvas, containerWidth, cropWhitespace = false, containerHeight = null) {
    if (!activeDoc || !canvas) return null;
    const safePage = Math.max(1, Math.min(activeDoc.numPages, pageNum));
    const page = await activeDoc.getPage(safePage);

    if (renderTasks.has(safePage)) {
      try { renderTasks.get(safePage).cancel(); } catch (e) {}
      renderTasks.delete(safePage);
    }

    const baseViewport = page.getViewport({ scale: 1.0 });
    const targetCssWidth = Math.max(1, Math.min(containerWidth || 760, 920));
    const maxCssHeight = Number.isFinite(containerHeight) && containerHeight > 0
      ? containerHeight
      : Infinity;
    const cssScale = Math.min(
      targetCssWidth / baseViewport.width,
      maxCssHeight / baseViewport.height
    );
    const renderCssWidth = baseViewport.width * cssScale;
    const renderCssHeight = baseViewport.height * cssScale;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: cssScale * dpr });

    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    canvas.style.width = `${Math.round(renderCssWidth)}px`;
    canvas.style.height = `${Math.round(renderCssHeight)}px`;

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const task = page.render({ canvasContext: ctx, viewport });
    renderTasks.set(safePage, task);
    try {
      await task.promise;
    } catch (err) {
      if (err && err.name === 'RenderingCancelledException') return null;
      throw err;
    } finally {
      if (renderTasks.get(safePage) === task) renderTasks.delete(safePage);
    }

    const fullWidth = canvas.width;
    const fullHeight = canvas.height;
    let crop = { x: 0, y: 0, w: 1, h: 1 };
    let cssWidth = Math.round(renderCssWidth);
    let cssHeight = Math.round(renderCssHeight);

    if (cropWhitespace) {
      try {
        const bounds = findNonWhitePixelBounds(ctx, fullWidth, fullHeight);
        if (bounds) {
          const padding = Math.ceil(Math.max(dpr * 8, Math.min(fullWidth, fullHeight) * 0.012));
          const horizontalBounds = expandBoundsToMinimum(
            Math.max(0, bounds.minX - padding),
            Math.min(fullWidth, bounds.maxX + padding),
            fullWidth,
            Math.ceil(fullWidth / 1.45)
          );
          const left = horizontalBounds.start;
          const right = horizontalBounds.end;
          const top = Math.max(0, bounds.minY - padding);
          const bottom = Math.min(fullHeight, bounds.maxY + padding);
          const croppedWidth = right - left;
          const croppedHeight = bottom - top;

          if (croppedWidth > 0 && croppedHeight > 0 &&
            (croppedWidth < fullWidth * 0.985 || croppedHeight < fullHeight * 0.985)) {
            const image = ctx.createImageData(croppedWidth, croppedHeight);
            const rowBytes = croppedWidth * 4;
            for (let row = 0; row < croppedHeight; row++) {
              const sourceStart = ((top + row) * fullWidth + left) * 4;
              image.data.set(
                bounds.imageData.data.subarray(sourceStart, sourceStart + rowBytes),
                row * rowBytes
              );
            }
            canvas.width = croppedWidth;
            canvas.height = croppedHeight;
            canvas.getContext('2d').putImageData(image, 0, 0);
            cssWidth = croppedWidth / dpr;
            cssHeight = croppedHeight / dpr;
            canvas.style.width = `${cssWidth}px`;
            canvas.style.height = `${cssHeight}px`;
            crop = {
              x: left / fullWidth,
              y: top / fullHeight,
              w: croppedWidth / fullWidth,
              h: croppedHeight / fullHeight
            };
          }
        }
      } catch (err) {
        console.warn('Automatic PDF margin crop failed; showing the full page instead.', err);
      }
    }

    return { cssWidth, cssHeight, crop };
  }

  function charVisualWeight(ch) {
    if (/[iljtfr.,;:'"`!|()[\]{}]/.test(ch)) return 0.52;
    if (/[mwMW@%]/.test(ch)) return 1.42;
    if (/[A-Z]/.test(ch)) return 1.15;
    if (ch === ' ') return 0.48;
    return 0.95;
  }

  function proportionalOffset(str, startIdx, endIdx) {
    let total = 0;
    let before = 0;
    let span = 0;
    for (let i = 0; i < str.length; i++) {
      const w = charVisualWeight(str[i]);
      total += w;
      if (i < startIdx) before += w;
      else if (i < endIdx) span += w;
    }
    if (total <= 0) return { relStart: 0, relLen: 1 };
    return { relStart: before / total, relLen: span / total };
  }

  /**
   * Detect median normal font height across boxes so giant drop-caps (e.g., big NCERT "अ")
   * NEVER stretch the highlight box of the whole line!
   */
  function computeMedianHeight(boxes) {
    if (!boxes.length) return 12;
    const hs = boxes.map((b) => b.height).sort((a, b) => a - b);
    return hs[Math.floor(hs.length / 2)] || 12;
  }

  /**
   * Split a sorted baseline group whenever there's a large horizontal gutter gap
   * (crucial so 2-column school PDFs never merge Left & Right column lines together!).
   */
  function splitLineGroupByGutter(items, vpW, medianH) {
    items.sort((a, b) => a.x - b.x);
    const segments = [];
    const gapThreshold = Math.max(medianH * 2.1, vpW * 0.032);
    let current = [items[0]];

    for (let i = 1; i < items.length; i++) {
      const prev = items[i - 1];
      const cur = items[i];
      const gap = cur.x - prev.xEnd;
      if (gap > gapThreshold) {
        segments.push(current);
        current = [cur];
      } else {
        current.push(cur);
      }
    }
    segments.push(current);
    return segments;
  }

  /**
   * Smart Multi-Column Reading Order (Left Column completely BEFORE Right Column!).
   * Keeps full-width headers/titles at top and full-width footers at bottom.
   * Works cleanly on BOTH text-based PDFs and Tesseract OCR scanned PDFs!
   */
  function orderLinesByColumns(lines) {
    if (!lines || lines.length < 6) return lines;

    // Inspect horizontal span of each line (in % of page width)
    const metas = lines.map((line, idx) => {
      const r = (line.rects && line.rects[0]) || { x: 0, y: idx * 2, w: 80, h: 2 };
      return {
        line,
        x0: r.x,
        x1: r.x + r.w,
        y: r.y,
        w: r.w,
        h: r.h
      };
    });

    // Try candidate vertical gutters between 42% and 58% of page width
    let bestGutter = null;
    let bestScore = 0;

    for (let g = 42; g <= 58; g += 2) {
      let leftCount = 0;
      let rightCount = 0;
      let crossingCount = 0;
      for (const m of metas) {
        if (m.x1 <= g + 3.5 && m.w < 56) leftCount += 1;
        else if (m.x0 >= g - 3.5 && m.w < 56) rightCount += 1;
        else crossingCount += 1;
      }
      // Valid 2-column page: substantial lines on BOTH left & right, relatively few crossing lines
      if (leftCount >= 3 && rightCount >= 3 && crossingCount <= Math.max(4, metas.length * 0.45)) {
        const score = Math.min(leftCount, rightCount) * 2 - crossingCount;
        if (score > bestScore) {
          bestScore = score;
          bestGutter = g;
        }
      }
    }

    if (bestGutter === null) {
      // Single-column page -> normal top-to-bottom order
      return metas.sort((a, b) => a.y - b.y || a.x0 - b.x0).map((m) => m.line);
    }

    const leftCol = [];
    const rightCol = [];
    const spanning = [];

    for (const m of metas) {
      if (m.x1 <= bestGutter + 3.5 && m.w < 56) leftCol.push(m);
      else if (m.x0 >= bestGutter - 3.5 && m.w < 56) rightCol.push(m);
      else spanning.push(m);
    }

    leftCol.sort((a, b) => a.y - b.y || a.x0 - b.x0);
    rightCol.sort((a, b) => a.y - b.y || a.x0 - b.x0);

    const colStartY = Math.min(
      leftCol[0] ? leftCol[0].y : Infinity,
      rightCol[0] ? rightCol[0].y : Infinity
    );
    const colEndY = Math.max(
      leftCol.length ? leftCol[leftCol.length - 1].y + leftCol[leftCol.length - 1].h : 0,
      rightCol.length ? rightCol[rightCol.length - 1].y + rightCol[rightCol.length - 1].h : 0
    );

    const topSpan = spanning.filter((m) => m.y < colStartY - 0.5).sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const midSpan = spanning.filter((m) => m.y >= colStartY - 0.5 && m.y <= colEndY + 0.5).sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const botSpan = spanning.filter((m) => m.y > colEndY + 0.5).sort((a, b) => a.y - b.y || a.x0 - b.x0);

    // Order: Top full-width title -> Left column completely -> Right column completely -> Mid/Bottom spans
    return [...topSpan, ...leftCol, ...rightCol, ...midSpan, ...botSpan].map((m) => m.line);
  }

  /**
   * Detect legacy non-Unicode Hindi fonts (Chanakya / KrutiDev / Walkman-Chanakya / Shivaji / DevLys)
   * where PDF.js extracts garbled ASCII like "vkius" instead of Unicode Hindi "आपने"!
   */
  const LEGACY_HINDI_FONT_RE = /(?:kruti|chanakya|walkman|devlys|shivaji|kundli|sulekh|shusha|aps-c|dv-tt|agra|narad|prakriti|gyan|bharat|priya|sarala|surekh|dvbw)/i;
  const COMMON_EN_STOPWORDS_RE = /^(?:the|and|for|that|with|this|from|have|not|are|was|you|can|will|about|when|your|what|which|their|there|would|could|should|been|into|more|some|than|then|them|they|were|also|just|only|other|after|before|because|chapter|page|habit|habits|book|time|life|one|two|three|in|of|to|is|it|on|at|by|or|as|an|be|we|he|she)$/i;
  const GARBLED_HINDI_WORD_RE = /(?:[a-z][A-Z][a-z]|[a-z][;,.][a-z]|(?:vk|kk|iz|Hk|dk|ds|dh|fu|fo|gS|gks|fof|lg|D;k|dks|bl|dh|ls|es|us|ij|jk|rk|sa|pa|ek|tk|ok|yd))/;

  function hasLegacyGarbledHindiEncoding(textContent, rawLines) {
    // 1. Direct PDF font name match (instant & accurate for NCERT/school PDFs)
    const styles = (textContent && textContent.styles) || {};
    for (const fontKey of Object.keys(styles)) {
      const fam = (styles[fontKey] && styles[fontKey].fontFamily) || '';
      if (LEGACY_HINDI_FONT_RE.test(fam) || LEGACY_HINDI_FONT_RE.test(fontKey)) {
        return true;
      }
    }

    // 2. Statistical gibberish & broken PUA font check (works even when font names are anonymized as F1, F2...)
    const joined = (rawLines || []).map((l) => l.text).join(' ');
    // Private Use Area glyphs or replacement chars indicate broken non-Unicode Hindi font mapping
    const puaCount = (joined.match(/[\uE000-\uF8FF\uFFFD]/g) || []).length;
    if (puaCount >= 6 && puaCount >= joined.replace(/\s/g, '').length * 0.08) {
      return true;
    }
    // If real Unicode Devanagari is already present, encoding is fine!
    const devanagariChars = (joined.match(/[\u0900-\u097F]/g) || []).length;
    const latinWords = (joined.match(/[A-Za-z;]{2,}/g) || []);
    if (latinWords.length < 8) return false;
    if (devanagariChars > latinWords.length * 2) return false;

    let enStopHits = 0;
    let garbledHits = 0;
    for (const w of latinWords) {
      const clean = w.toLowerCase().replace(/[^a-z]/g, '');
      if (COMMON_EN_STOPWORDS_RE.test(clean)) enStopHits += 1;
      if (GARBLED_HINDI_WORD_RE.test(w)) garbledHits += 1;
    }

    const enStopRatio = enStopHits / latinWords.length;
    const garbledRatio = garbledHits / latinWords.length;

    // Normal English books have ~25-45% stopwords; Chanakya/KrutiDev Hindi has <6% stopwords & lots of mixed-case/cluster tokens!
    if (enStopRatio < 0.08 && (garbledRatio >= 0.14 || garbledHits >= 6)) {
      return true;
    }
    return false;
  }

  /**
   * Convert PDF.js textContent items into ordered visual lines with exact % highlight boxes.
   * Properly separates 2-column school layouts & prevents giant drop-caps from stretching boxes!
   */
  function extractVisualLinesFromTextContent(textContent, viewport) {
    const items = textContent.items || [];
    const vpW = viewport.width || 1;
    const vpH = viewport.height || 1;

    const rawBoxes = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const str = (item.str || '').replace(/\s+/g, ' ');
      if (!str.trim()) continue;

      const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
      const fontHeight = Math.max(6, Math.hypot(tx[2], tx[3]) || (item.height ? Math.abs(item.height * viewport.scale) : 12));
      const x = tx[4];
      const yBottom = tx[5];
      const yTop = yBottom - fontHeight * 0.9;
      const width = Math.max(4, (item.width || 0) * viewport.scale);
      const height = fontHeight * 1.12;

      rawBoxes.push({
        str,
        x,
        yTop,
        yBottom,
        yMid: yTop + height / 2,
        xEnd: x + width,
        height
      });
    }

    if (!rawBoxes.length) return [];

    const medianH = computeMedianHeight(rawBoxes);
    // Filter out extreme drop-cap decorative height when matching lines
    const isDropCap = (b) => b.height > medianH * 2.1 && b.str.trim().length <= 2;

    rawBoxes.sort((a, b) => {
      const tol = Math.min(medianH, a.height, b.height) * 0.45;
      if (Math.abs(a.yMid - b.yMid) > tol) return a.yMid - b.yMid;
      return a.x - b.x;
    });

    // Group items lying on the same visual baseline (ignoring drop-caps for tolerance!)
    const lineGroups = [];
    const dropCaps = [];
    for (const b of rawBoxes) {
      if (isDropCap(b)) {
        dropCaps.push(b);
        continue;
      }
      const last = lineGroups[lineGroups.length - 1];
      if (last) {
        const tol = Math.min(medianH * 0.65, Math.max(last.avgH, b.height) * 0.45);
        if (Math.abs(last.yMid - b.yMid) <= tol) {
          last.items.push(b);
          last.yMid = (last.yMid * (last.items.length - 1) + b.yMid) / last.items.length;
          last.avgH = Math.min(medianH * 1.45, Math.max(last.avgH, b.height));
          continue;
        }
      }
      lineGroups.push({ items: [b], yMid: b.yMid, avgH: Math.min(b.height, medianH * 1.8) });
    }

    for (const cap of dropCaps) {
      let closestGroup = null;
      let closestDistance = Infinity;
      for (const group of lineGroups) {
        const firstX = Math.min(...group.items.map((item) => item.x));
        const horizontalGap = firstX - cap.xEnd;
        const verticalDistance = Math.abs(cap.yBottom - group.yMid);
        if (
          cap.x < firstX &&
          horizontalGap >= -medianH * 0.75 &&
          horizontalGap <= medianH * 1.5 &&
          verticalDistance <= medianH * 1.5 &&
          verticalDistance < closestDistance
        ) {
          closestGroup = group;
          closestDistance = verticalDistance;
        }
      }

      if (closestGroup) {
        closestGroup.items.push(cap);
        closestGroup.items.sort((a, b) => a.x - b.x);
      } else {
        lineGroups.push({ items: [cap], yMid: cap.yMid, avgH: medianH });
      }
    }

    lineGroups.sort((a, b) => a.yMid - b.yMid);

    // Split each baseline group across column gutters so Left & Right columns NEVER merge!
    const lines = [];
    for (const group of lineGroups) {
      const columnSegments = splitLineGroupByGutter(group.items, vpW, medianH);
      for (const segItems of columnSegments) {
        let text = '';
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let prevEnd = null;
        const charRanges = [];

        for (let itemIndex = 0; itemIndex < segItems.length; itemIndex++) {
          const it = segItems[itemIndex];
          const prevItem = itemIndex > 0 ? segItems[itemIndex - 1] : null;
          const dropCapPrefix = prevItem && isDropCap(prevItem) && Array.from(prevItem.str.trim()).length === 1;
          const spaceThreshold = dropCapPrefix ? medianH * 0.8 : it.height * 0.14;
          const isDevanagariGlue =
            DEVANAGARI_COMBINING_START_RE.test(it.str) ||
            DEVANAGARI_HALANT_END_RE.test(text);
          if (
            text &&
            !isDevanagariGlue &&
            prevEnd !== null &&
            it.x - prevEnd > spaceThreshold &&
            !text.endsWith(' ') &&
            !it.str.startsWith(' ')
          ) {
            text += ' ';
          }
          const itemWidth = Math.max(2, it.xEnd - it.x);
          const itemLen = Math.max(1, it.str.length);
          const startOffset = text.length;
          text += it.str;
          charRanges.push({
            start: startOffset,
            end: startOffset + it.str.length,
            str: it.str,
            x: it.x,
            w: itemWidth,
            len: itemLen,
            yTop: it.yTop,
            height: it.height
          });
          prevEnd = it.xEnd;
          if (it.x < minX) minX = it.x;
          if (it.xEnd > maxX) maxX = it.xEnd;
        }

        const cleaned = normalizeHindiText(text);
        if (!cleaned) continue;

        const normalItems = segItems.filter((item) => !isDropCap(item));
        const verticalItems = normalItems.length ? normalItems : segItems;
        verticalItems.forEach((item) => {
          minY = Math.min(minY, item.yTop);
          maxY = Math.max(maxY, item.yTop + item.height);
        });

        // Cap vertical box cleanly against normal line height so highlights never overlap adjacent lines!
        const cappedH = Math.min(maxY - minY, Math.max(medianH * 1.55, verticalItems[0].height * 1.25));
        const padX = 1.5;
        const xPct = Math.max(0, ((minX - padX) / vpW) * 100);
        const yPct = Math.max(0, (minY / vpH) * 100);
        const wPct = Math.min(100 - xPct, ((maxX - minX + padX * 2) / vpW) * 100);
        const hPct = Math.min(100 - yPct, (cappedH / vpH) * 100);

        const words = [];
        const linePixelW = Math.max(4, maxX - minX);
        const totalStrLen = Math.max(1, cleaned.length);
        let cursor = 0;
        const tokens = cleaned.split(' ');
        tokens.forEach((tok) => {
          if (!tok) return;
          const idxInRaw = text.indexOf(tok, cursor);
          let wxPct;
          let wwPct;
          let wyPct = yPct;
          let whPct = hPct;
          if (idxInRaw >= 0 && charRanges.length) {
            const hit = charRanges.find((r) => idxInRaw >= r.start && idxInRaw < r.end);
            if (hit) {
              const localStart = Math.max(0, idxInRaw - hit.start);
              const localEnd = Math.min(hit.str.length, localStart + tok.length);
              const { relStart, relLen } = proportionalOffset(hit.str, localStart, localEnd);
              const startPx = hit.x + hit.w * relStart;
              const endPx = Math.min(maxX, startPx + Math.max(4, hit.w * relLen));
              wxPct = Math.max(0, ((startPx - 0.5) / vpW) * 100);
              wwPct = Math.min(100 - wxPct, ((endPx - startPx + 1) / vpW) * 100);
              const ownH = Math.min(hit.height * 1.1, medianH * 1.42);
              wyPct = Math.max(0, (hit.yTop / vpH) * 100);
              whPct = Math.min(100 - wyPct, (ownH / vpH) * 100);
            }
            cursor = idxInRaw + tok.length;
          }
          if (wxPct === undefined) {
            const startPx = minX + (Math.max(0, cursor) / totalStrLen) * linePixelW;
            const widthPx = Math.max(6, (tok.length / totalStrLen) * linePixelW);
            wxPct = Math.max(0, ((startPx - 1) / vpW) * 100);
            wwPct = Math.min(100 - wxPct, ((widthPx + 2) / vpW) * 100);
          }
          words.push({
            text: tok,
            x: round2(wxPct),
            y: round2(wyPct),
            w: round2(Math.max(0.6, wwPct)),
            h: round2(Math.max(0.6, whPct))
          });
        });

        lines.push({
          text: cleaned,
          rects: [{ x: round2(xPct), y: round2(yPct), w: round2(wPct), h: round2(hPct) }],
          words
        });
      }
    }

    return orderLinesByColumns(lines);
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  // Regex patterns for non-book clutter (watermarks, URLs, page numbers, divider symbols)
  const URL_OR_DOMAIN_RE = /\b(?:https?:\/\/|www\.|bit\.ly\/|t\.me\/|tinyurl\.com\/|[a-z0-9-]+\.(?:com|org|net|in|co|io|info|edu|gov|me|xyz|pdf)(?:\/\S*)?)/i;
  const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/i;
  const PAGE_NUM_ONLY_RE = /^[\s\-–—|•·\[\]().,/\\]*\d{1,5}[\s\-–—|•·\[\]().,/\\]*$/;
  const PAGE_LABEL_RE = /^(?:page|pg|p\.?|पृष्ठ|पेज)\s*\d{1,5}(?:\s*(?:of|\/|का)\s*\d{1,5})?[\s\-–—|.]*$/i;
  const WATERMARK_PHRASE_RE = /\b(?:downloaded\s+from|courtesy\s+of|all\s+rights\s+reserved|copyright\s*©|free\s+e-?books?|visit\s+us|join\s+telegram|oceanofpdf|z-?lib(?:rary)?|pdfdrive|epubpub|libgen|hindustanbooks|manybooks)\b/i;
  const SYMBOL_ONLY_RE = /^[\s\-–—_=*~•·.…,;:!?|/\\()[\]{}<>@#$%^&+'"`]+$/;

  /**
   * Decide whether an extracted line is non-book clutter that should be skipped during Read Aloud.
   * Example skipped lines:
   *   - "2  www.hindustanbooks.com"
   *   - "14", "- 14 -", "Page 14 of 290"
   *   - Running short margins/watermarks at top (<8%) or bottom (>90%) of the page
   *   - Decorative symbol dividers ("***", "-----")
   */
  function isJunkReadingLine(line) {
    if (!line || !line.text) return true;
    const txt = line.text.trim();
    if (!txt) return true;

    // 1. Divider/punctuation-only lines or single isolated non-letter symbols
    if (SYMBOL_ONLY_RE.test(txt)) return true;

    // 2. Pure page numbers & "Page 12 of 290"
    if (PAGE_NUM_ONLY_RE.test(txt) || PAGE_LABEL_RE.test(txt)) return true;

    // 3. Website URLs, emails, and common watermark phrases
    const yPct = line.rects && line.rects[0] ? line.rects[0].y : 50;
    const isMargin = yPct < 10 || yPct > 88;
    const hasUrl = URL_OR_DOMAIN_RE.test(txt);
    const hasEmail = EMAIL_RE.test(txt);
    const hasWatermark = WATERMARK_PHRASE_RE.test(txt);

    // Strip URL/email/numbers and check if any real book sentence remains
    const stripped = txt
      .replace(URL_OR_DOMAIN_RE, '')
      .replace(EMAIL_RE, '')
      .replace(WATERMARK_PHRASE_RE, '')
      .replace(/[\d\s\-–—|•·\[\]().,/\\:]+/g, '')
      .trim();

    if ((hasUrl || hasEmail || hasWatermark) && stripped.length < 18) {
      return true;
    }

    // 4. Short running margin headers/footers (e.g., "2  ATOMIC HABITS")
    if (isMargin && txt.length <= 42) {
      // Only remove a leading page number; trailing numbers can be meaningful Hindi headings.
      const hasLeadingPageNum = /^\d{1,4}\s+\S/.test(txt);
      const endsWithSentencePunct = /[.!?।]$/.test(txt);
      if ((hasLeadingPageNum && !endsWithSentencePunct) || hasUrl || hasEmail || hasWatermark) {
        return true;
      }
      // Single very short uppercase margin title without sentence punctuation
      if (!endsWithSentencePunct && txt === txt.toUpperCase() && txt.length <= 32 && /[A-Z]/.test(txt)) {
        return true;
      }
    }

    // 5. Remove tiny isolated watermark tokens containing URLs anywhere on the page if standalone
    if (hasUrl && txt.split(/\s+/).length <= 4) {
      return true;
    }

    return false;
  }

  /**
   * Filter non-book clutter lines while keeping genuine book text intact.
   * Also strips trailing/leading inline URL/watermark tokens on mixed lines if needed.
   */
  function filterBookLines(lines) {
    const enabled = !(window.SunoConfig && window.SunoConfig.getSettings().smartFilter === false);
    if (!enabled) return lines;
    return (lines || []).filter((line) => !isJunkReadingLine(line));
  }

  /**
   * Sample a few pages to decide if this PDF is mostly text-based (normal ebook)
   * or mostly scanned photos (needs batch OCR).
   */
  async function isMostlyScannedDocument() {
    if (!activeDoc) return false;
    const total = activeDoc.numPages;
    const samplePages = [];
    const step = Math.max(1, Math.floor(total / 5));
    for (let p = 1; p <= total && samplePages.length < 5; p += step) {
      samplePages.push(p);
    }
    if (total > 1 && !samplePages.includes(Math.min(2, total))) {
      samplePages.push(Math.min(2, total));
    }

    let textPages = 0;
    for (const p of samplePages) {
      try {
        const page = await activeDoc.getPage(p);
        const vp = page.getViewport({ scale: 1.0 });
        const tc = await page.getTextContent();
        const chars = (tc.items || []).reduce((acc, it) => acc + (it.str || '').trim().length, 0);
        if (chars >= 40) {
          const sampleLines = extractVisualLinesFromTextContent(tc, vp);
          if (hasLegacyGarbledHindiEncoding(tc, sampleLines)) {
            // Legacy KrutiDev/Chanakya NCERT PDF -> treat like scanned book so OCR extracts real Unicode Hindi!
            continue;
          }
          textPages += 1;
        }
      } catch (e) {}
    }
    // If no sampled page has clean Unicode selectable text, treat as scanned/OCR book!
    return textPages === 0;
  }

  /**
   * Extract text-based page data (fast). Marks `isLikelyScanned` if page is an image/photo.
   */
  async function extractPage(pageNum, ocrLang, ocrMode = 'print') {
    if (!activeDoc) throw new Error('No PDF opened.');
    const safePage = Math.max(1, Math.min(activeDoc.numPages, pageNum));
    const recognitionMode = ocrMode === 'handwriting' ? 'handwriting' : 'print';
    const cacheKey = `${safePage}:${recognitionMode}`;
    if (pageDataCache.has(cacheKey)) {
      return pageDataCache.get(cacheKey);
    }

    const page = await activeDoc.getPage(safePage);
    const viewport = page.getViewport({ scale: 1.0 });
    const textContent = await page.getTextContent();
    const rawLines = extractVisualLinesFromTextContent(textContent, viewport);
    const unfilteredChars = rawLines.map((l) => l.text).join('').replace(/\s/g, '').length;
    const isGarbledHindi = hasLegacyGarbledHindiEncoding(textContent, rawLines);
    const lines = isGarbledHindi ? [] : filterBookLines(rawLines);
    const rawText = lines.map((l) => l.text).join('\n').trim();
    // Mark as needing OCR if page has no embedded text OR uses broken legacy Hindi ASCII fonts (e.g. "vkius")
    const isLikelyScanned = unfilteredChars < 15 || isGarbledHindi;
    const isEmptyOrImageOnly = lines.length === 0;

    // If page looks scanned, check persistent IndexedDB OCR cache right away
    if (isLikelyScanned && activePdfId && window.SunoStorage && window.SunoStorage.getOcrCache) {
      const lang = ocrLang || (window.SunoConfig && window.SunoConfig.getSettings().ocrLang) || 'eng+hin';
      const cachedOcr = await window.SunoStorage.getOcrCache(activePdfId, safePage, lang, recognitionMode);
      const cachedMathpix = await window.SunoStorage.getOcrCache(activePdfId, safePage, lang, 'mathpix');
      const savedOcr = cachedMathpix || cachedOcr;
      if (savedOcr && Array.isArray(savedOcr.lines) && savedOcr.lines.length) {
        const cleanOcrLines = savedOcr.ocrMode === 'mathpix' || recognitionMode === 'handwriting'
          ? savedOcr.lines
          : filterBookLines(savedOcr.lines);
        const ocrConfidence = Number.isFinite(savedOcr.confidence) ? savedOcr.confidence : null;
        const result = {
          pageNum: safePage,
          lines: cleanOcrLines,
          sentences: cleanOcrLines.map((l) => l.text),
          rawText: cleanOcrLines.map((l) => l.text).join('\n'),
          isLikelyScanned: true,
          isEmptyOrImageOnly: cleanOcrLines.length === 0,
          fromOcr: true,
          ocrLang: lang,
          ocrMode: savedOcr.ocrMode || recognitionMode,
          ocrSource: savedOcr.ocrSource || 'local',
          ocrConfidence,
          originalMathpixText: savedOcr.originalMathpixText || '',
          reviewed: savedOcr.reviewed === true,
          needsReview: savedOcr.needsReview === true ||
            (savedOcr.reviewed !== true && recognitionMode === 'handwriting' &&
              (ocrConfidence === null || ocrConfidence < 50))
        };
        pageDataCache.set(cacheKey, result);
        return result;
      }
    }

    const result = {
      pageNum: safePage,
      lines,
      sentences: lines.map((l) => l.text),
      rawText,
      isLikelyScanned,
      isEmptyOrImageOnly,
      fromOcr: false
    };

    if (!isLikelyScanned) {
      pageDataCache.set(cacheKey, result);
    }
    return result;
  }

  /**
   * Initialize or reuse Tesseract.js v5 worker for the requested OCR language (`eng+hin`, etc.).
   */
  async function getOcrWorker(lang, onProgress) {
    if (typeof Tesseract === 'undefined') {
      throw new Error('OCR engine (Tesseract.js) failed to load. Check your internet connection.');
    }
    activeOcrProgressCb = onProgress || null;
    if (ocrWorker && ocrWorkerLang === lang) {
      return ocrWorker;
    }
    if (ocrWorker) {
      try { await ocrWorker.terminate(); } catch (e) {}
      ocrWorker = null;
      ocrWorkerLang = null;
    }

    activeOcrProgressCb && activeOcrProgressCb({ status: `Loading ${lang} OCR model (first time only)...`, progress: 0.08 });
    ocrWorker = await Tesseract.createWorker(lang, 1, {
      workerPath: new URL('./vendor/tesseract/worker.min.js', document.baseURI).href,
      corePath: new URL('./vendor/tesseract/tesseract-core-lstm.wasm.js', document.baseURI).href,
      logger: (m) => {
        if (!activeOcrProgressCb || !m) return;
        const pct = typeof m.progress === 'number' ? m.progress : 0;
        let label = m.status || 'Scanning...';
        if (label.includes('loading tesseract')) label = 'Starting OCR engine...';
        else if (label.includes('loading language')) label = `Downloading ${lang} pack...`;
        else if (label.includes('initializing')) label = 'Preparing scanner...';
        else if (label.includes('recognizing')) label = 'Scanning text...';
        activeOcrProgressCb({ status: label, progress: pct });
      }
    });
    try {
      await ocrWorker.setParameters({
        tessedit_pageseg_mode: '3', // automatic layout segmentation
        preserve_interword_spaces: '1'
      });
    } catch (e) {}
    ocrWorkerLang = lang;
    return ocrWorker;
  }

  async function renderPageForCloudOcr(pageNum) {
    if (!activeDoc) throw new Error('No PDF opened.');
    const safePage = Math.max(1, Math.min(activeDoc.numPages, pageNum));
    const page = await activeDoc.getPage(safePage);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const scale = Math.min(2.2, 2200 / Math.max(baseViewport.width, baseViewport.height, 1));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport }).promise;
    enhanceCanvasForFastOcr(context, canvas.width, canvas.height);

    let dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    while (dataUrl.length > 1_850_000 && canvas.width > 1000) {
      const smaller = document.createElement('canvas');
      smaller.width = Math.round(canvas.width * 0.8);
      smaller.height = Math.round(canvas.height * 0.8);
      const smallerContext = smaller.getContext('2d', { willReadFrequently: true });
      smallerContext.drawImage(canvas, 0, 0, smaller.width, smaller.height);
      canvas.width = smaller.width;
      canvas.height = smaller.height;
      canvas.getContext('2d', { willReadFrequently: true }).drawImage(
        smaller,
        0,
        0,
        smaller.width,
        smaller.height
      );
      dataUrl = canvas.toDataURL('image/jpeg', 0.78);
    }

    if (dataUrl.length > 1_850_000) {
      throw new Error('This page image is too large to send for cloud OCR.');
    }
    return dataUrl;
  }

  /**
   * Run high-accuracy OCR on scanned / legacy-font Hindi & English PDF pages.
   * Preserves thin Devanagari matras using soft grayscale + higher optimal scale.
   */
  async function runOcrOnPage(pageNum, lang, onProgress, ocrMode = 'print') {
    if (!activeDoc) throw new Error('No PDF opened.');
    const safePage = Math.max(1, Math.min(activeDoc.numPages, pageNum));
    const rawLang = lang || (window.SunoConfig && window.SunoConfig.getSettings().ocrLang) || 'eng+hin';
    const recognitionMode = ocrMode === 'handwriting' ? 'handwriting' : 'print';
    // In Tesseract 5 LSTM, putting `hin` first prioritizes Devanagari matras & danda `।` accurately
    const tesseractLang = rawLang === 'eng+hin' ? 'hin+eng' : rawLang;

    const page = await activeDoc.getPage(safePage);
    const baseVp = page.getViewport({ scale: 1.0 });
    const desiredScale = tesseractLang.includes('hin') ? 2.0 : 1.6;
    const maxDim = tesseractLang.includes('hin') ? 2000 : 1700;
    const safeScale = Math.min(desiredScale, maxDim / Math.max(baseVp.width, baseVp.height, 1));
    const vp = page.getViewport({ scale: safeScale });

    const offCanvas = document.createElement('canvas');
    offCanvas.width = Math.round(vp.width);
    offCanvas.height = Math.round(vp.height);
    const ctx = offCanvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, offCanvas.width, offCanvas.height);

    onProgress && onProgress({ status: 'Rendering page...', progress: 0.05 });
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    enhanceCanvasForFastOcr(ctx, offCanvas.width, offCanvas.height);

    const worker = await getOcrWorker(tesseractLang, onProgress);
    let data;
    let ocrConfidence = null;
    if (recognitionMode === 'handwriting') {
      let bestScore = -1;
      const pageSegmentationModes = ['6', '11', '3'];
      for (let i = 0; i < pageSegmentationModes.length; i += 1) {
        await worker.setParameters({
          tessedit_pageseg_mode: pageSegmentationModes[i],
          preserve_interword_spaces: '1'
        });
        onProgress && onProgress({
          status: `Trying handwriting layout ${i + 1}/${pageSegmentationModes.length}...`,
          progress: 0.55 + (i / pageSegmentationModes.length) * 0.4
        });
        const result = await worker.recognize(offCanvas);
        const confidence = Number.isFinite(result.data.confidence) && result.data.confidence >= 0
          ? result.data.confidence
          : null;
        const score = confidence === null
          ? (String(result.data.text || '').trim() ? 0 : -1)
          : confidence;
        if (!data || score > bestScore) {
          bestScore = score;
          data = result.data;
          ocrConfidence = confidence;
        }
      }
    } else {
      await worker.setParameters({
        tessedit_pageseg_mode: '3',
        preserve_interword_spaces: '1'
      });
      const result = await worker.recognize(offCanvas);
      data = result.data;
      ocrConfidence = Number.isFinite(data.confidence) && data.confidence >= 0
        ? data.confidence
        : null;
    }
    activeOcrProgressCb = null;

    const w = offCanvas.width || 1;
    const h = offCanvas.height || 1;
    const ocrLines = [];
    const rawWords = Array.isArray(data.words) ? data.words : [];

    (data.lines || []).forEach((line) => {
      const txt = normalizeHindiText(line.text || '');
      if (!txt || txt.length < 2) return;
      if (recognitionMode !== 'handwriting' &&
          typeof line.confidence === 'number' && line.confidence < 25 && txt.length < 4) return;
      const b = line.bbox || { x0: 0, y0: 0, x1: w, y1: 0 };
      const xPct = Math.max(0, (b.x0 / w) * 100);
      const yPct = Math.max(0, (b.y0 / h) * 100);
      const wPct = Math.min(100 - xPct, ((b.x1 - b.x0) / w) * 100);
      const hPct = Math.min(100 - yPct, ((b.y1 - b.y0) / h) * 100);

      // Attach exact Tesseract word bounding boxes belonging to this line
      const lineWords = [];
      rawWords.forEach((wd) => {
        const wtxt = (wd.text || '').trim();
        if (!wtxt || !wd.bbox) return;
        const wMidY = (wd.bbox.y0 + wd.bbox.y1) / 2;
        const wMidX = (wd.bbox.x0 + wd.bbox.x1) / 2;
        if (wMidY >= b.y0 - 4 && wMidY <= b.y1 + 4 && wMidX >= b.x0 - 4 && wMidX <= b.x1 + 4) {
          const wx = Math.max(0, (wd.bbox.x0 / w) * 100);
          const wy = Math.max(0, (wd.bbox.y0 / h) * 100);
          lineWords.push({
            text: wtxt,
            x: round2(wx),
            y: round2(wy),
            w: round2(Math.min(100 - wx, ((wd.bbox.x1 - wd.bbox.x0) / w) * 100)),
            h: round2(Math.min(100 - wy, ((wd.bbox.y1 - wd.bbox.y0) / h) * 100))
          });
        }
      });

      // Fallback to line.text proportional splits if Tesseract word list missed words
      const finalWords = lineWords.length
        ? lineWords
        : txt.split(' ').filter(Boolean).map((tok, idx, arr) => ({
            text: tok,
            x: round2(xPct + (idx / Math.max(1, arr.length)) * wPct),
            y: round2(yPct),
            w: round2(Math.max(0.6, wPct / Math.max(1, arr.length))),
            h: round2(hPct)
          }));

      ocrLines.push({
        text: txt,
        rects: [{ x: round2(xPct), y: round2(yPct), w: round2(wPct), h: round2(hPct) }],
        words: finalWords
      });
    });

    if (!ocrLines.length && data.text && data.text.trim()) {
      data.text.split(/\n+/).forEach((t) => {
        const cleaned = t.trim();
        if (cleaned) ocrLines.push({ text: cleaned, rects: [] });
      });
    }

    const orderedOcrLines = orderLinesByColumns(ocrLines);
    const cleanedOcrLines = recognitionMode === 'handwriting'
      ? orderedOcrLines
      : filterBookLines(orderedOcrLines);
    const result = {
      pageNum: safePage,
      lines: cleanedOcrLines,
      sentences: cleanedOcrLines.map((l) => l.text),
      rawText: cleanedOcrLines.map((l) => l.text).join('\n'),
      isLikelyScanned: true,
      isEmptyOrImageOnly: cleanedOcrLines.length === 0,
      fromOcr: true,
      ocrLang: rawLang,
      ocrMode: recognitionMode,
      ocrSource: 'local',
      ocrConfidence,
      reviewed: false,
      needsReview: recognitionMode === 'handwriting' && (ocrConfidence === null || ocrConfidence < 50)
    };

    pageDataCache.set(`${safePage}:${recognitionMode}`, result);
    if (activePdfId && orderedOcrLines.length && window.SunoStorage && window.SunoStorage.saveOcrCache) {
      await window.SunoStorage.saveOcrCache(
        activePdfId,
        safePage,
        rawLang,
        {
          lines: orderedOcrLines,
          confidence: ocrConfidence,
          ocrMode: recognitionMode,
          ocrSource: 'local',
          reviewed: false,
          needsReview: result.needsReview
        },
        recognitionMode
      );
    }

    return result;
  }

  /**
   * Detect primary script of a line (for auto Hindi / English / Multi-language voices).
   */
  function detectLanguage(text) {
    if (/[\u0900-\u097F]/.test(text)) return 'hi-IN';
    if (/[\u0980-\u09FF]/.test(text)) return 'bn-IN';
    if (/[\u0A80-\u0AFF]/.test(text)) return 'gu-IN';
    if (/[\u0B80-\u0BFF]/.test(text)) return 'ta-IN';
    if (/[\u0C00-\u0C7F]/.test(text)) return 'te-IN';
    if (/[\u0C80-\u0CFF]/.test(text)) return 'kn-IN';
    if (/[\u0D00-\u0D7F]/.test(text)) return 'ml-IN';
    if (/[\u0600-\u06FF]/.test(text)) return 'ur-PK';
    if (/[\u3040-\u30FF\u4E00-\u9FFF]/.test(text)) return 'ja-JP';
    return 'en-IN';
  }

  async function searchText(query, maxMatches = 20) {
    if (!activeDoc || !query.trim()) return [];
    const needle = query.trim().toLowerCase();
    const matches = [];
    for (let p = 1; p <= activeDoc.numPages; p++) {
      const pageData = await extractPage(p);
      for (let i = 0; i < pageData.sentences.length; i++) {
        if (pageData.sentences[i].toLowerCase().includes(needle)) {
          matches.push({ page: p, sentence: i, snippet: pageData.sentences[i] });
          if (matches.length >= maxMatches) return matches;
        }
      }
    }
    return matches;
  }

  function closeDocument() {
    cancelAllRenders();
    if (activeDoc) {
      try { activeDoc.destroy(); } catch (e) {}
      activeDoc = null;
    }
    activePdfId = null;
    pageDataCache.clear();
  }

  /**
   * Generate a lightweight JPEG cover thumbnail from Page 1 of a PDF ArrayBuffer.
   * Uses a separate temporary PDF.js document so it never interrupts an open Reader PDF.
   */
  async function generateCoverThumbnail(arrayBuffer, targetWidth = 200) {
    ensureWorker();
    if (typeof pdfjsLib === 'undefined' || !arrayBuffer) return '';
    let tempDoc = null;
    try {
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) });
      tempDoc = await loadingTask.promise;
      const page = await tempDoc.getPage(1);
      const baseVp = page.getViewport({ scale: 1.0 });
      const scale = targetWidth / Math.max(1, baseVp.width);
      const vp = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      return canvas.toDataURL('image/jpeg', 0.8);
    } catch (e) {
      console.warn('Cover thumbnail generation skipped:', e);
      return '';
    } finally {
      if (tempDoc) {
        try { await tempDoc.destroy(); } catch (e) {}
      }
    }
  }

  /**
   * Estimate average words per page across the book (fast sample of up to 8 pages, <150ms)
   * so Amazon Kindle-style "Book left" reading time updates accurately at any speed.
   */
  async function estimateBookWordsPerPage() {
    if (!activeDoc) return 240;
    const total = activeDoc.numPages;
    const step = Math.max(1, Math.floor(total / 8));
    const samples = [];
    for (let p = 1; p <= total && samples.length < 8; p += step) samples.push(p);

    let totalWords = 0;
    let countedPages = 0;
    for (const p of samples) {
      try {
        const pd = await extractPage(p);
        const words = (pd.sentences || []).join(' ').trim().split(/\s+/).filter(Boolean).length;
        if (words >= 15) {
          totalWords += words;
          countedPages += 1;
        }
      } catch (e) {}
    }
    return countedPages > 0 ? Math.round(totalWords / countedPages) : 240;
  }

  /**
   * Read PDF Table of Contents / Chapters outline (`[{ title, page }]`) if embedded in the PDF.
   * Returns sorted chapter start pages or [] when the PDF has no outline bookmarks.
   */
  async function getChapters() {
    if (!activeDoc || typeof activeDoc.getOutline !== 'function') return [];
    try {
      const outline = await activeDoc.getOutline();
      if (!outline || !outline.length) return [];
      const chapters = [];
      const walk = async (items) => {
        for (const it of items) {
          if (it.dest) {
            try {
              const dest = typeof it.dest === 'string' ? await activeDoc.getDestination(it.dest) : it.dest;
              if (Array.isArray(dest) && dest[0]) {
                const idx = await activeDoc.getPageIndex(dest[0]);
                const pageNum = idx + 1;
                if (pageNum >= 1 && pageNum <= activeDoc.numPages) {
                  chapters.push({ title: String(it.title || '').trim(), page: pageNum });
                }
              }
            } catch (e) {}
          }
          if (Array.isArray(it.items) && it.items.length) {
            await walk(it.items);
          }
        }
      };
      await walk(outline);
      // Deduplicate and sort by page number
      const seen = new Set();
      return chapters
        .sort((a, b) => a.page - b.page)
        .filter((c) => {
          if (seen.has(c.page)) return false;
          seen.add(c.page);
          return true;
        });
    } catch (e) {
      return [];
    }
  }

  function clearPageCache() {
    pageDataCache.clear();
  }

  window.SunoPDFEngine = {
    openDocument,
    closeDocument,
    getNumPages,
    renderPageToCanvas,
    renderPageForCloudOcr,
    extractPage,
    runOcrOnPage,
    isMostlyScannedDocument,
    estimateBookWordsPerPage,
    getChapters,
    clearPageCache,
    generateCoverThumbnail,
    detectLanguage,
    searchText
  };
})(window);
