/**
 * SunoPDF — Dual Voice TTS Engine
 *
 * Engine 1: Natural Voice (Edge AI Neural MP3 via FastAPI `edge-tts` backend)
 *   - Exact Microsoft Edge Read Aloud quality (Hindi, English, Indian & Global languages)
 *   - Plays real `<audio>` MP3 + Media Session API -> KEEPS PLAYING ON LOCK SCREEN / SCREEN OFF!
 *   - Two playback modes:
 *       a) 'page' (Recommended): Full page as 1 continuous MP3 so iOS Safari never stops when locked!
 *       b) 'sentence': Sentence-by-sentence MP3 with prefetching & exact highlighting.
 *
 * Engine 2: Device / Robotic Voice (Built-in Web Speech API `speechSynthesis`)
 *   - 100% Free, Offline, Zero Backend Delay
 *   - Auto-detects Hindi/English/Multi-language per sentence
 */
(function (window) {
  'use strict';

  const audioEl = new Audio();
  audioEl.preload = 'auto';
  audioEl.playsInline = true;

  let isPlaying = false;
  let isPaused = false;
  let currentSentences = [];
  let currentIndex = 0;
  let currentWordIndex = 0;
  let currentMeta = { title: 'SunoPDF', pageNum: 1, totalPages: 1 };
  let activeObjectUrl = null;
  let currentAbortController = null;
  let sleepTimerId = null;
  let sleepEndAt = 0;
  let sleepOnPageEnd = false;
  let currentEngineActive = 'natural'; // tracks active engine for current play session

  // Cache of prefetched sentence blob URLs
  const prefetchCache = new Map();

  // Fast-start chunk cache & warm-up state
  const pageAudioCache = new Map(); // cacheKey -> { blob, timings, words }
  const pageAudioInFlight = new Map(); // cacheKey -> Promise
  let lastBackendOkAt = 0;
  let chunkSessionToken = 0;
  let syncRafId = null;
  let bgMetaTimerId = null;
  let activeTickFn = null;
  let activeWordTimings = null;
  let activeSegTimings = null;

  function stopSyncLoop() {
    if (syncRafId !== null) {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
    if (bgMetaTimerId !== null) {
      clearInterval(bgMetaTimerId);
      bgMetaTimerId = null;
    }
  }

  function startBgMetaUpdater() {
    if (bgMetaTimerId !== null) clearInterval(bgMetaTimerId);
    // When phone screen is locked, rAF is paused -> lightweight 1s timer keeps Lock Screen live line updated!
    bgMetaTimerId = setInterval(() => {
      if (!isPlaying || isPaused || audioEl.paused || currentEngineActive !== 'natural') {
        clearInterval(bgMetaTimerId);
        bgMetaTimerId = null;
        return;
      }
      if (!document.hidden) return;
      const tNow = audioEl.currentTime || 0;
      const activeW = activeWordTimings && activeWordTimings.length
        ? findActiveWordFast(tNow, activeWordTimings)
        : null;
      const nextSeg = activeW
        ? activeW.seg
        : (activeSegTimings && activeSegTimings.length
            ? findActiveSegmentByTime(tNow, activeSegTimings, currentIndex)
            : currentIndex);
      if (nextSeg !== currentIndex) {
        currentIndex = nextSeg;
        updateMediaSessionMetadata();
        updateMediaSessionPositionState();
      }
    }, 1000);
  }

  /**
   * Binary-search active word at `t` seconds — O(log n), instant at 60fps!
   */
  function findActiveWordFast(currentTime, words) {
    if (!words || !words.length) return null;
    let lo = 0;
    let hi = words.length - 1;
    let ans = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const w = words[mid];
      if (currentTime >= w.start) {
        ans = w;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans || words[0];
  }

  const FIRST_CHUNK_CHARS = 180;   // ~1-2 lines -> instant ~1.5s start!
  const BRIDGE_CHUNK_CHARS = 620;  // ~25-35s Hindi audio -> ALWAYS ready before Chunk 1 ends (prevents mid-read freeze!)
  const NEXT_CHUNK_CHARS = 1100;   // ~50-70s continuous smooth MP3 -> safe for lock screen AND fast enough on Render!
  const PREFETCH_NEXT_PAGE_CHARS = 700; // Always finishes downloading before current page ends!

  function buildPageCacheKey(sentences, settings) {
    const joined = (sentences || []).join('||');
    return `${settings.voiceMode}|${settings.hiVoice}|${settings.enVoice}|${settings.speed}|${joined.length}|${joined.slice(0, 140)}|${joined.slice(-80)}`;
  }

  function storePageAudioCache(key, entry) {
    // Pre-create objectUrl right away so onended swaps SYNCHRONOUSLY (crucial for screen-off playback!)
    if (entry && entry.blob && !entry.objectUrl) {
      entry.objectUrl = URL.createObjectURL(entry.blob);
    }
    pageAudioCache.set(key, entry);
    if (pageAudioCache.size > 10) {
      const oldest = pageAudioCache.keys().next().value;
      const oldEntry = pageAudioCache.get(oldest);
      if (oldEntry && oldEntry.objectUrl && oldEntry.objectUrl !== activeObjectUrl) {
        try { URL.revokeObjectURL(oldEntry.objectUrl); } catch (e) {}
      }
      pageAudioCache.delete(oldest);
    }
  }

  function takeChunkFrom(sentences, startIdx, startWordIdx, maxChars) {
    const segs = [];
    let chars = 0;
    let i = startIdx;
    while (i < sentences.length) {
      const raw = sentences[i] || '';
      const text = i === startIdx && startWordIdx > 0 ? sliceLineFromWord(raw, startWordIdx) : raw;
      if (segs.length > 0 && chars + text.length > maxChars) break;
      segs.push(text);
      chars += text.length;
      i += 1;
      if (chars >= maxChars) break;
    }
    return {
      segs,
      startIdx,
      startWordIdx,
      nextIdx: i
    };
  }

  function prefetchChunk(chunk, settings) {
    if (!chunk || !chunk.segs || !chunk.segs.length) return null;
    const key = buildPageCacheKey(chunk.segs, settings);
    if (pageAudioCache.has(key)) return Promise.resolve(pageAudioCache.get(key));
    if (pageAudioInFlight.has(key)) return pageAudioInFlight.get(key);

    // Try once, with 1 gentle automatic retry on transient mobile/Render network glitch
    const promise = fetchTimedNaturalAudio(chunk.segs, settings)
      .catch(() => new Promise((r) => setTimeout(r, 350)).then(() => fetchTimedNaturalAudio(chunk.segs, settings)))
      .then((res) => {
        lastBackendOkAt = Date.now();
        storePageAudioCache(key, res);
        pageAudioInFlight.delete(key);
        return res;
      })
      .catch(() => {
        pageAudioInFlight.delete(key);
        return null;
      });
    pageAudioInFlight.set(key, promise);
    return promise;
  }

  /**
   * Silently prefetch next page as a LARGE continuous MP3 (pre-created objectUrl)
   * so when Page N ends with the phone screen LOCKED, Page N+1 starts synchronously!
   */
  function prefetchPageAudio(sentences) {
    const settings = window.SunoConfig.getSettings();
    if ((settings.voiceEngine || 'natural') !== 'natural') return;
    if (!Array.isArray(sentences) || !sentences.length) return;
    const nextChunk = takeChunkFrom(sentences, 0, 0, PREFETCH_NEXT_PAGE_CHARS);
    prefetchChunk(nextChunk, settings);
  }

  /**
   * Silently ping /health on app startup so free cloud hosting (Render.com) wakes up
   * BEFORE the user even taps Play!
   */
  function warmUpBackend(backendUrl) {
    const clean = (backendUrl || (window.SunoConfig && window.SunoConfig.getSettings().ttsBackendUrl) || '').replace(/\/+$/, '');
    if (!clean) return;
    fetch(`${clean}/health`, { method: 'GET', cache: 'no-store' })
      .then((res) => {
        if (res && res.ok) lastBackendOkAt = Date.now();
      })
      .catch(() => {});
  }

  // Callbacks set by app.js
  let callbacks = {
    onSentenceChange: () => {},
    onWordChange: () => {},
    onStateChange: () => {},
    onPageEnded: () => {},
    onStatus: () => {},
    onError: () => {}
  };

  function setCallbacks(cb) {
    callbacks = Object.assign({}, callbacks, cb || {});
  }

  function clearPrefetchCache() {
    prefetchCache.forEach((url) => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    });
    prefetchCache.clear();
  }

  function updateMediaSessionPositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    try {
      if (currentEngineActive === 'natural' && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        navigator.mediaSession.setPositionState({
          duration: audioEl.duration,
          playbackRate: audioEl.playbackRate || 1.0,
          position: Math.min(audioEl.currentTime || 0, audioEl.duration)
        });
      }
    } catch (e) {}
  }

  function revokeActiveUrl() {
    // Only revoke URLs that aren't owned by pageAudioCache (cache handles its own cleanup)
    if (activeObjectUrl) {
      let stillCached = false;
      pageAudioCache.forEach((entry) => {
        if (entry && entry.objectUrl === activeObjectUrl) stillCached = true;
      });
      if (!stillCached) {
        try { URL.revokeObjectURL(activeObjectUrl); } catch (e) {}
      }
      activeObjectUrl = null;
    }
  }

  function emitState() {
    callbacks.onStateChange({
      isPlaying,
      isPaused,
      currentIndex,
      engine: currentEngineActive,
      sleepEndAt,
      sleepOnPageEnd
    });
    updateMediaSessionPlaybackState();
  }

  /* ---- Media Session API (Rich Lock Screen & Notification Controls) ---- */
  function updateMediaSessionMetadata() {
    if (!('mediaSession' in navigator)) return;
    try {
      const currentLine = currentSentences[currentIndex] && currentSentences[currentIndex].trim();
      const pageInfo = currentMeta.pageNum && currentMeta.totalPages
        ? `Page ${currentMeta.pageNum} / ${currentMeta.totalPages}`
        : '';
      const customArtist = [currentMeta.title || 'SunoPDF', pageInfo].filter(Boolean).join(' • ');
      const artworkUrl = new URL('./icons/icon-512.png', window.location.href).href;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentLine || currentMeta.title || 'SunoPDF Document',
        artist: customArtist,
        album: currentMeta.lockSubtitle || 'SunoPDF Voice Reader',
        artwork: [
          { src: artworkUrl, sizes: '512x512', type: 'image/png' }
        ]
      });
    } catch (e) {}
  }

  function setLockSubtitle(subtitle) {
    const nextSubtitle = subtitle || '';
    if (currentMeta.lockSubtitle === nextSubtitle) return;
    currentMeta.lockSubtitle = nextSubtitle;
    if (isPlaying) {
      updateMediaSessionMetadata();
    }
  }

  function updateMediaSessionPlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? (isPaused ? 'paused' : 'playing') : 'none';
    } catch (e) {}
  }

  function setupMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler('play', () => resume());
      navigator.mediaSession.setActionHandler('pause', () => pause());
      navigator.mediaSession.setActionHandler('stop', () => stop());
      navigator.mediaSession.setActionHandler('previoustrack', () => prevSentence());
      navigator.mediaSession.setActionHandler('nexttrack', () => nextSentence());
      navigator.mediaSession.setActionHandler('seekbackward', () => {
        if (currentEngineActive === 'natural' && audioEl.currentTime > 0) {
          audioEl.currentTime = Math.max(0, audioEl.currentTime - 15);
        } else {
          prevSentence();
        }
      });
      navigator.mediaSession.setActionHandler('seekforward', () => {
        if (currentEngineActive === 'natural' && audioEl.duration) {
          audioEl.currentTime = Math.min(audioEl.duration, audioEl.currentTime + 15);
        } else {
          nextSentence();
        }
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (currentEngineActive === 'natural' && details && typeof details.seekTime === 'number' && Number.isFinite(audioEl.duration)) {
          audioEl.currentTime = Math.max(0, Math.min(audioEl.duration, details.seekTime));
          updateMediaSessionPositionState();
        }
      });
    } catch (e) {
      console.warn('MediaSession handler setup warning:', e);
    }
  }

  /* ---- Backend Request Helpers ---- */
  function buildVoicePayload(text, settings) {
    return {
      text: text,
      voice: settings.voiceMode || 'auto',
      hi_voice: settings.hiVoice || 'hi-IN-SwaraNeural',
      en_voice: settings.enVoice || 'en-IN-NeerjaNeural',
      rate: Number(settings.speed) || 1.0
    };
  }

  async function fetchNaturalAudioBlob(text, settings, signal) {
    const baseUrl = (settings.ttsBackendUrl || '').replace(/\/+$/, '');
    if (!baseUrl) {
      throw new Error('TTS Backend URL not set. Open Settings or switch to Device Voice.');
    }

    const res = await fetch(`${baseUrl}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildVoicePayload(text, settings)),
      signal
    });

    if (!res.ok) {
      let detail = res.statusText;
      try {
        const json = await res.json();
        detail = json.detail || detail;
      } catch (e) {}
      throw new Error(`TTS error (${res.status}): ${detail}`);
    }
    return res.blob();
  }

  async function fetchSentenceBlobUrl(index, settings) {
    if (index < 0 || index >= currentSentences.length) return null;
    const key = `${settings.voiceMode}|${settings.hiVoice}|${settings.enVoice}|${settings.speed}|${index}|${currentSentences[index].slice(0, 40)}`;
    if (prefetchCache.has(key)) return prefetchCache.get(key);

    const blob = await fetchNaturalAudioBlob(currentSentences[index], settings);
    const url = URL.createObjectURL(blob);
    prefetchCache.set(key, url);
    // Keep prefetch cache tiny
    if (prefetchCache.size > 4) {
      const firstKey = prefetchCache.keys().next().value;
      try { URL.revokeObjectURL(prefetchCache.get(firstKey)); } catch (e) {}
      prefetchCache.delete(firstKey);
    }
    return url;
  }

  /* ---- Weighted sentence highlighting during continuous page MP3 playback ---- */
  function estimateSentenceIndex(currentTime, duration, sentences, startOffset) {
    if (!duration || !sentences.length) return startOffset;
    const remaining = sentences.slice(startOffset);
    const totalChars = remaining.reduce((sum, s) => sum + Math.max(8, s.length), 0) || 1;
    const ratio = Math.max(0, Math.min(0.9999, currentTime / duration));
    const targetChar = ratio * totalChars;

    let acc = 0;
    for (let i = 0; i < remaining.length; i++) {
      acc += Math.max(8, remaining[i].length);
      if (acc >= targetChar) return startOffset + i;
    }
    return sentences.length - 1;
  }

  function base64ToBlob(base64, mimeType) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType || 'audio/mpeg' });
  }

  async function fetchTimedNaturalAudio(segments, settings, signal) {
    const baseUrl = (settings.ttsBackendUrl || '').replace(/\/+$/, '');
    if (!baseUrl) {
      throw new Error('TTS Backend URL not set. Open Settings or switch to Device Voice.');
    }

    const res = await fetch(`${baseUrl}/tts/timed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segments,
        voice: settings.voiceMode || 'auto',
        hi_voice: settings.hiVoice || 'hi-IN-SwaraNeural',
        en_voice: settings.enVoice || 'en-IN-NeerjaNeural',
        rate: Number(settings.speed) || 1.0,
        include_words: true
      }),
      signal
    });

    if (!res.ok) {
      throw new Error(`TIMED_HTTP_${res.status}`);
    }
    const json = await res.json();
    const blob = base64ToBlob(json.audio_base64, json.mime_type || 'audio/mpeg');
    return {
      blob,
      timings: Array.isArray(json.timings) ? json.timings : [],
      words: Array.isArray(json.words) ? json.words : [],
      durationSec: json.duration_sec || 0
    };
  }

  function findActiveWordByTime(currentTime, words) {
    if (!words || !words.length) return null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (currentTime >= w.start && currentTime <= w.end) {
        return w;
      }
      if (currentTime < w.start) {
        return i > 0 ? words[i - 1] : w;
      }
    }
    return words[words.length - 1];
  }

  function findActiveSegmentByTime(currentTime, timings, fallbackStartIdx) {
    if (!timings.length) return fallbackStartIdx;
    for (let i = 0; i < timings.length; i++) {
      const t = timings[i];
      if (currentTime >= t.start && currentTime <= t.end) {
        return t.index;
      }
      if (currentTime < t.start) {
        return i > 0 ? timings[i - 1].index : t.index;
      }
    }
    return timings[timings.length - 1].index;
  }

  function sliceLineFromWord(text, wordIdx) {
    const tokens = String(text || '').split(/\s+/).filter(Boolean);
    if (!tokens.length || wordIdx <= 0) return String(text || '');
    if (wordIdx >= tokens.length) return tokens[tokens.length - 1];
    return tokens.slice(wordIdx).join(' ');
  }

  /**
   * Bind audioEl to a prepared chunk & start playing SYNCHRONOUSLY when called from `onended`
   * (critical so Android Chrome & iPhone Safari NEVER kill background audio on screen lock!).
   */
  function startPreparedChunk(chunk, timedRes, fallbackBlob, myToken, settings) {
    const startIdx = chunk.startIdx;
    const startWordIdx = chunk.startWordIdx;
    let timings = null;
    let wordTimings = null;
    let srcUrl = null;

    if (timedRes) {
      if (!timedRes.objectUrl && timedRes.blob) {
        timedRes.objectUrl = URL.createObjectURL(timedRes.blob);
      }
      srcUrl = timedRes.objectUrl;
      timings = (timedRes.timings || []).map((t) => ({
        index: startIdx + t.index,
        start: t.start,
        end: t.end
      }));
      wordTimings = (timedRes.words || []).map((w) => ({
        seg: startIdx + w.seg,
        w: w.seg === 0 ? startWordIdx + w.w : w.w,
        start: w.start,
        end: w.end
      }));
    } else if (fallbackBlob) {
      revokeActiveUrl();
      srcUrl = URL.createObjectURL(fallbackBlob);
    }

    if (!srcUrl) {
      stop();
      return;
    }

    activeObjectUrl = srcUrl;
    audioEl.src = srcUrl;
    audioEl.playbackRate = 1.0;
    audioEl.ontimeupdate = null;
    stopSyncLoop();
    activeWordTimings = wordTimings;
    activeSegTimings = timings;

    const AUDIO_LEAD_SEC = 0.06;
    const tickHighlight = () => {
      if (!isPlaying || audioEl.paused || myToken !== chunkSessionToken) {
        syncRafId = null;
        return;
      }
      const tNow = (audioEl.currentTime || 0) + AUDIO_LEAD_SEC;
      const activeW = wordTimings && wordTimings.length
        ? findActiveWordFast(tNow, wordTimings)
        : null;

      if (activeW) {
        if (activeW.seg !== currentIndex) {
          currentIndex = activeW.seg;
          updateMediaSessionMetadata();
          updateMediaSessionPositionState();
          callbacks.onSentenceChange(currentIndex);
        }
        if (activeW.w !== currentWordIndex) {
          currentWordIndex = activeW.w;
          callbacks.onWordChange(currentIndex, currentWordIndex);
        }
      } else {
        const nextIdx = timings && timings.length
          ? findActiveSegmentByTime(tNow, timings, startIdx)
          : estimateSentenceIndex(tNow, audioEl.duration, chunk.segs, 0) + startIdx;
        if (nextIdx !== currentIndex) {
          currentIndex = nextIdx;
          currentWordIndex = 0;
          updateMediaSessionMetadata();
          updateMediaSessionPositionState();
          callbacks.onSentenceChange(currentIndex);
        }
      }
      syncRafId = requestAnimationFrame(tickHighlight);
    };

    // Precompute next chunk NOW so `onended` can swap SYNCHRONOUSLY with ZERO async wait!
    // Use medium BRIDGE chunk right after first chunk so Hindi NEVER freezes waiting on Render!
    const nextMaxChars = chunk.isFirstChunk ? BRIDGE_CHUNK_CHARS : NEXT_CHUNK_CHARS;
    const nextChunkObj = chunk.nextIdx < currentSentences.length
      ? takeChunkFrom(currentSentences, chunk.nextIdx, 0, nextMaxChars)
      : null;
    const nextChunkKey = nextChunkObj ? buildPageCacheKey(nextChunkObj.segs, settings) : null;

    audioEl.onloadedmetadata = () => updateMediaSessionPositionState();

    audioEl.onended = () => {
      stopSyncLoop();
      if (!isPlaying || myToken !== chunkSessionToken) return;

      if (nextChunkObj) {
        const readyEntry = pageAudioCache.get(nextChunkKey);
        if (readyEntry && readyEntry.objectUrl) {
          // SYNCHRONOUS swap directly inside `onended` -> keeps screen-off MediaSession ALIVE!
          startPreparedChunk(nextChunkObj, readyEntry, null, myToken, window.SunoConfig.getSettings());
          return;
        }
        // Fallback if still downloading
        playNaturalPageMode(nextChunkObj.startIdx, 0, window.SunoConfig.getSettings(), false);
      } else {
        handlePageComplete();
      }
    };

    audioEl.onerror = () => {
      stopSyncLoop();
      if (!isPlaying || myToken !== chunkSessionToken) return;
      callbacks.onError('Audio playback error. Try switching to Device Voice.');
      stop();
    };

    const playPromise = audioEl.play();
    activeTickFn = tickHighlight;
    if (!document.hidden) {
      syncRafId = requestAnimationFrame(tickHighlight);
    }
    startBgMetaUpdater();

    callbacks.onStatus('Playing Natural Voice • Safe to lock screen 🔒');
    updateMediaSessionMetadata();
    emitState();

    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(() => {
          updateMediaSessionPositionState();
        })
        .catch((err) => {
          if (err && err.name === 'AbortError') return;
          if (!isPlaying || myToken !== chunkSessionToken) return;
          callbacks.onStatus('Tap Play again to continue background audio.');
          isPaused = true;
          emitState();
        });
    }

    // Double-prefetch: queue NEXT chunk immediately AND the chunk after that so Hindi NEVER stalls!
    if (nextChunkObj) {
      prefetchChunk(nextChunkObj, settings);
      if (nextChunkObj.nextIdx < currentSentences.length) {
        const afterNextObj = takeChunkFrom(currentSentences, nextChunkObj.nextIdx, 0, NEXT_CHUNK_CHARS);
        setTimeout(() => {
          if (isPlaying && myToken === chunkSessionToken) prefetchChunk(afterNextObj, settings);
        }, 450);
      }
    }
    // Prefetch Page N+1 early as soon as current chunk reaches within last 2 chunks of the page
    if ((!nextChunkObj || nextChunkObj.nextIdx >= currentSentences.length) && typeof callbacks.onPlaybackReady === 'function') {
      callbacks.onPlaybackReady();
    }
  }

  /* ---- Engine 1: Fast-Start Rolling Natural Voice (Edge Neural MP3 + Lock-Screen Safe) ---- */
  async function playNaturalPageMode(startIdx, startWordIdx, settings, isFirstChunk = true) {
    if (currentAbortController) currentAbortController.abort();
    currentAbortController = new AbortController();

    if (isFirstChunk) chunkSessionToken += 1;
    const myToken = chunkSessionToken;

    if (startIdx >= currentSentences.length) {
      handlePageComplete();
      return;
    }

    const chunkSize = isFirstChunk ? FIRST_CHUNK_CHARS : NEXT_CHUNK_CHARS;
    const chunk = takeChunkFrom(currentSentences, startIdx, startWordIdx, chunkSize);
    chunk.isFirstChunk = isFirstChunk;
    if (!chunk.segs.length || chunk.segs.every((s) => !s.trim())) {
      handlePageComplete();
      return;
    }

    const cacheKey = buildPageCacheKey(chunk.segs, settings);
    // INSTANT SYNCHRONOUS HIT if prefetched (crucial when advancing to Page N+1 while locked!)
    if (pageAudioCache.has(cacheKey)) {
      startPreparedChunk(chunk, pageAudioCache.get(cacheKey), null, myToken, settings);
      return;
    }

    const serverIsWarm = Date.now() - lastBackendOkAt < 8 * 60 * 1000;
    callbacks.onStatus(serverIsWarm ? 'Starting voice...' : 'Connecting to voice server...');
    const wakeHintTimer = setTimeout(() => {
      if (isPlaying && !isPaused && myToken === chunkSessionToken) {
        callbacks.onStatus(serverIsWarm
          ? 'Generating natural audio...'
          : 'Waking up free voice server (~30s)... or switch to Device Voice for instant play.');
      }
    }, serverIsWarm ? 4500 : 2800);

    try {
      let fallbackBlob = null;
      let timedRes = null;

      if (pageAudioInFlight.has(cacheKey)) {
        timedRes = await pageAudioInFlight.get(cacheKey);
      }

      if (!timedRes) {
        try {
          timedRes = await fetchTimedNaturalAudio(chunk.segs, settings, currentAbortController.signal);
          lastBackendOkAt = Date.now();
          storePageAudioCache(cacheKey, timedRes);
        } catch (timedErr) {
          if (timedErr && timedErr.name === 'AbortError') throw timedErr;
          fallbackBlob = await fetchNaturalAudioBlob(chunk.segs.join(' '), settings, currentAbortController.signal);
          lastBackendOkAt = Date.now();
        }
      }

      clearTimeout(wakeHintTimer);
      if (!isPlaying || isPaused || myToken !== chunkSessionToken) return;

      startPreparedChunk(chunk, timedRes, fallbackBlob, myToken, settings);
    } catch (err) {
      clearTimeout(wakeHintTimer);
      if (err && err.name === 'AbortError') return;
      callbacks.onError(err.message || 'Natural voice server unreachable.');
      callbacks.onStatus('Voice server unreachable — switch to Device Voice or check Settings URL.');
      isPlaying = false;
      isPaused = false;
      emitState();
    }
  }

  async function playNaturalSentenceMode(index, settings) {
    if (index >= currentSentences.length) {
      handlePageComplete();
      return;
    }

    currentIndex = index;
    updateMediaSessionMetadata();
    callbacks.onSentenceChange(currentIndex);
    callbacks.onStatus('Loading sentence audio...');

    try {
      const url = await fetchSentenceBlobUrl(index, settings);
      if (!isPlaying || isPaused || currentIndex !== index) return;

      audioEl.src = url;
      audioEl.playbackRate = 1.0;
      audioEl.ontimeupdate = null;

      audioEl.onended = () => {
        if (!isPlaying || isPaused) return;
        if (currentIndex + 1 < currentSentences.length) {
          playNaturalSentenceMode(currentIndex + 1, window.SunoConfig.getSettings());
        } else {
          handlePageComplete();
        }
      };

      audioEl.onerror = () => {
        if (!isPlaying) return;
        callbacks.onError('Sentence audio error.');
      };

      await audioEl.play();
      callbacks.onStatus('Playing Natural Voice (Sentence mode)');
      updateMediaSessionMetadata();
      emitState();

      // Prefetch next sentence silently
      if (index + 1 < currentSentences.length) {
        fetchSentenceBlobUrl(index + 1, settings).catch(() => {});
      }
    } catch (err) {
      callbacks.onError(err.message || 'Could not load natural voice.');
      isPlaying = false;
      isPaused = false;
      emitState();
    }
  }

  /* ---- Engine 2: Device / Robotic Voice (Web Speech API) ---- */
  function pickBestDeviceVoice(langCode) {
    const voices = window.speechSynthesis ? window.speechSynthesis.getVoices() : [];
    if (!voices.length) return null;

    const exact = voices.find((v) => v.lang.toLowerCase() === langCode.toLowerCase());
    if (exact) return exact;

    const prefix = langCode.split('-')[0].toLowerCase();
    const byPrefix = voices.find((v) => v.lang.toLowerCase().startsWith(prefix));
    if (byPrefix) return byPrefix;

    return voices[0];
  }

  function playDeviceSentence(index, settings, startWordIdx = 0) {
    if (!('speechSynthesis' in window)) {
      callbacks.onError('Device speech is not supported in this browser.');
      stop();
      return;
    }

    if (index >= currentSentences.length) {
      handlePageComplete();
      return;
    }

    window.speechSynthesis.cancel();
    currentIndex = index;
    currentWordIndex = startWordIdx || 0;
    updateMediaSessionMetadata();
    callbacks.onSentenceChange(currentIndex);
    callbacks.onWordChange(currentIndex, currentWordIndex);

    const fullText = currentSentences[index];
    const spokenText = startWordIdx > 0 ? sliceLineFromWord(fullText, startWordIdx) : fullText;
    const utter = new SpeechSynthesisUtterance(spokenText);
    const detectedLang = settings.voiceMode && settings.voiceMode !== 'auto'
      ? settings.voiceMode.split('-').slice(0, 2).join('-')
      : window.SunoPDFEngine.detectLanguage(spokenText);

    utter.lang = detectedLang;
    const voice = pickBestDeviceVoice(detectedLang);
    if (voice) utter.voice = voice;
    utter.rate = Math.max(0.5, Math.min(2.2, Number(settings.speed) || 1.0));

    // Word-level highlight where supported by OS/browser
    utter.onboundary = (ev) => {
      if (ev.name === 'word' && typeof ev.charIndex === 'number') {
        const prefix = spokenText.slice(0, ev.charIndex).trim();
        const relWordIdx = prefix ? prefix.split(/\s+/).length : 0;
        currentWordIndex = startWordIdx + relWordIdx;
        callbacks.onWordChange(currentIndex, currentWordIndex);
      }
    };

    utter.onend = () => {
      if (!isPlaying || isPaused) return;
      if (currentIndex + 1 < currentSentences.length) {
        playDeviceSentence(currentIndex + 1, window.SunoConfig.getSettings(), 0);
      } else {
        handlePageComplete();
      }
    };

    utter.onerror = (ev) => {
      if (ev.error === 'interrupted' || ev.error === 'canceled') return;
      callbacks.onError(`Device voice error: ${ev.error}`);
    };

    callbacks.onStatus('Device Voice (Stops on lock — use Natural for screen-off)');
    window.speechSynthesis.speak(utter);
    emitState();
  }

  /* ---- Page completion & Sleep Timer ---- */
  function handlePageComplete() {
    if (sleepOnPageEnd) {
      sleepOnPageEnd = false;
      stop();
      callbacks.onStatus('Sleep timer: Stopped at end of page.');
      return;
    }
    callbacks.onPageEnded();
  }

  function setSleepTimer(mode) {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    sleepEndAt = 0;
    sleepOnPageEnd = false;

    if (mode === 'off') {
      emitState();
      return;
    }
    if (mode === 'page') {
      sleepOnPageEnd = true;
      emitState();
      return;
    }
    const mins = Number(mode);
    if (mins > 0) {
      sleepEndAt = Date.now() + mins * 60 * 1000;
      sleepTimerId = setTimeout(() => {
        stop();
        callbacks.onStatus(`Sleep timer finished (${mins} min).`);
      }, mins * 60 * 1000);
      emitState();
    }
  }

  /* ---- Public Controls ---- */
  function play(sentences, startIndex, meta, startWordIndex = 0) {
    const settings = window.SunoConfig.getSettings();
    currentSentences = sentences || [];
    if (!currentSentences.length) {
      callbacks.onError('This page has no readable text.');
      return;
    }

    stop(true);
    currentIndex = Math.max(0, Math.min(currentSentences.length - 1, startIndex || 0));
    currentWordIndex = Math.max(0, startWordIndex || 0);
    currentMeta = Object.assign({}, currentMeta, meta || {});
    isPlaying = true;
    isPaused = false;
    currentEngineActive = settings.voiceEngine || 'natural';

    setupMediaSessionHandlers();
    updateMediaSessionMetadata();
    callbacks.onSentenceChange(currentIndex);
    callbacks.onWordChange(currentIndex, currentWordIndex);
    emitState();

    if (currentEngineActive === 'device') {
      playDeviceSentence(currentIndex, settings, currentWordIndex);
    } else if (settings.naturalPlaybackMode === 'sentence') {
      playNaturalSentenceMode(currentIndex, settings);
    } else {
      playNaturalPageMode(currentIndex, currentWordIndex, settings);
    }
  }

  function pause() {
    if (!isPlaying || isPaused) return;
    isPaused = true;
    stopSyncLoop();
    if (currentEngineActive === 'natural') {
      audioEl.pause();
    } else if ('speechSynthesis' in window) {
      window.speechSynthesis.pause();
    }
    callbacks.onStatus('Paused');
    emitState();
  }

  function resume() {
    if (!isPlaying) return;
    if (!isPaused) return;
    isPaused = false;
    const settings = window.SunoConfig.getSettings();

    if (currentEngineActive === 'natural') {
      if (audioEl.src) {
        audioEl.play()
          .then(() => {
            if (activeTickFn && !syncRafId && !document.hidden) {
              syncRafId = requestAnimationFrame(activeTickFn);
            }
            startBgMetaUpdater();
          })
          .catch(() => {
            play(currentSentences, currentIndex, currentMeta);
          });
      } else {
        play(currentSentences, currentIndex, currentMeta);
      }
      callbacks.onStatus('Playing Natural Voice • Safe to lock screen 🔒');
    } else if ('speechSynthesis' in window) {
      window.speechSynthesis.resume();
      callbacks.onStatus('Playing Device Voice (Offline)');
    }
    emitState();
  }

  function togglePlayPause(sentences, startIndex, meta, startWordIndex = 0) {
    if (!isPlaying) {
      play(sentences, startIndex, meta, startWordIndex);
    } else if (isPaused) {
      resume();
    } else {
      pause();
    }
  }

  function stop(silent = false) {
    chunkSessionToken += 1;
    stopSyncLoop();
    activeTickFn = null;
    isPlaying = false;
    isPaused = false;
    if (currentAbortController) {
      try { currentAbortController.abort(); } catch (e) {}
      currentAbortController = null;
    }
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
    revokeActiveUrl();
    clearPrefetchCache();

    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    if (!silent) {
      callbacks.onStatus('Ready');
      emitState();
    }
  }

  function nextSentence() {
    if (!currentSentences.length) return;
    if (currentIndex + 1 < currentSentences.length) {
      play(currentSentences, currentIndex + 1, currentMeta);
    } else {
      handlePageComplete();
    }
  }

  function prevSentence() {
    if (!currentSentences.length) return;
    const nextIdx = Math.max(0, currentIndex - 1);
    play(currentSentences, nextIdx, currentMeta);
  }

  async function checkBackendHealth(backendUrl) {
    const clean = (backendUrl || '').replace(/\/+$/, '');
    if (!clean) return { ok: false, error: 'URL is empty' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${clean}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, error: err.name === 'AbortError' ? 'Timeout (server may be waking up)' : err.message };
    }
  }

  async function fetchAvailableVoices(backendUrl) {
    const clean = (backendUrl || '').replace(/\/+$/, '');
    if (!clean) return window.SunoConfig.FALLBACK_NATURAL_VOICES;
    try {
      const res = await fetch(`${clean}/voices`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.voices) && data.voices.length) return data.voices;
      }
    } catch (e) {}
    return window.SunoConfig.FALLBACK_NATURAL_VOICES;
  }

  // Ensure device voices load on Chrome/Android
  if ('speechSynthesis' in window) {
    window.speechSynthesis.getVoices();
  }

  // Resume 60fps word-highlight sync instantly when the phone screen turns back ON
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isPlaying && !isPaused && currentEngineActive === 'natural') {
        if (activeTickFn && !syncRafId) {
          syncRafId = requestAnimationFrame(activeTickFn);
        }
        updateMediaSessionPositionState();
      } else if (document.hidden && isPlaying && !isPaused && currentEngineActive === 'natural') {
        startBgMetaUpdater();
      }
    });
  }

  window.SunoTTS = {
    setCallbacks,
    play,
    pause,
    resume,
    togglePlayPause,
    stop,
    nextSentence,
    prevSentence,
    prefetchPageAudio,
    warmUpBackend,
    setLockSubtitle,
    setSleepTimer,
    checkBackendHealth,
    fetchAvailableVoices,
    getState: () => ({ isPlaying, isPaused, currentIndex, engine: currentEngineActive })
  };
})(window);
