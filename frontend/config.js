/**
 * SunoPDF — App Configuration
 * Users can update the Natural Voice backend URL right inside the Settings tab.
 * All values persist in localStorage.
 */
(function (window) {
  'use strict';

  const SETTINGS_KEY = 'sunopdf_settings_v1';

  const PROD_BACKEND_URL = 'https://sunopdf-tts-backend.onrender.com';

  const IS_LOCALHOST =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  const IS_NATIVE_APP =
    typeof window !== 'undefined' &&
    window.Capacitor &&
    typeof window.Capacitor.nativePromise === 'function';
  const IS_LOCAL_DEVELOPMENT = IS_LOCALHOST && !IS_NATIVE_APP;

  const DEFAULT_SETTINGS = {
    // Capacitor uses localhost as its app origin; only browser-based local development uses localhost:8000.
    ttsBackendUrl: IS_LOCAL_DEVELOPMENT ? 'http://localhost:8000' : PROD_BACKEND_URL,

    // Voice & Reading Preferences
    voiceEngine: 'natural', // 'natural' (Edge Neural MP3, lock-screen) | 'device' (Offline Web Speech / Robotic)
    naturalPlaybackMode: 'page', // 'page' (best for iPhone/Android lock screen) | 'sentence' (crisp per-sentence highlight)
    voiceMode: 'auto', // 'auto' (Hindi + English mix auto-detect) | specific voice ID
    hiVoice: 'hi-IN-SwaraNeural',
    enVoice: 'en-IN-NeerjaNeural',
    speed: 1.0,
    theme: 'dark', // 'dark' | 'light'
    autoNextPage: true,
    readerViewMode: 'pdf', // 'pdf' (Edge-style visual page + highlight) | 'text' (large text view)
    mobileReaderViewMode: 'text',
    mobilePageTurnMode: 'horizontal',
    ocrLang: 'eng+hin', // Default Hindi + English OCR for scanned/photo-based PDFs
    ocrMode: 'print', // 'print' | 'handwriting' (on-device best-effort multi-pass OCR)
    smartFilter: true, // Skip page numbers, website URLs, watermarks, headers/footers & blank/image pages
    autoHideControlsSec: 5 // Auto-hide player/nav controls after N seconds while playing (0 = Off)
  };

  function getSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const merged = Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw));
        const hadLegacyCloudSettings = ['supabaseUrl', 'supabaseAnonKey', 'supabaseBucket']
          .some((key) => Object.prototype.hasOwnProperty.call(merged, key));
        delete merged.supabaseUrl;
        delete merged.supabaseAnonKey;
        delete merged.supabaseBucket;
        if (hadLegacyCloudSettings) {
          try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
          } catch (e) {
            console.warn('Could not remove legacy cloud settings from local storage:', e);
          }
        }
        // Auto-upgrade empty or localhost URL when opened on hosted HTTPS (phones/tablets)
        if (!IS_LOCAL_DEVELOPMENT && (!merged.ttsBackendUrl || merged.ttsBackendUrl.includes('localhost') || merged.ttsBackendUrl.includes('127.0.0.1'))) {
          merged.ttsBackendUrl = PROD_BACKEND_URL;
        }
        return merged;
      }
    } catch (e) {
      console.warn('Failed to load settings:', e);
    }
    return Object.assign({}, DEFAULT_SETTINGS);
  }

  function saveSettings(partial) {
    const next = Object.assign({}, getSettings(), partial);
    // Normalize trailing slash on URLs
    if (next.ttsBackendUrl) next.ttsBackendUrl = next.ttsBackendUrl.trim().replace(/\/+$/, '');
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch (e) {
      console.warn('Failed to save settings:', e);
    }
    return next;
  }

  // Curated fallback voice list (also fetched live from backend /voices when connected)
  const FALLBACK_NATURAL_VOICES = [
    { id: 'hi-IN-SwaraNeural', name: 'Swara (Hindi - Female)', lang: 'hi-IN', group: 'Hindi' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur (Hindi - Male)', lang: 'hi-IN', group: 'Hindi' },
    { id: 'en-IN-NeerjaNeural', name: 'Neerja (English India - Female)', lang: 'en-IN', group: 'English (India)' },
    { id: 'en-IN-NeerjaExpressiveNeural', name: 'Neerja Expressive (English India)', lang: 'en-IN', group: 'English (India)' },
    { id: 'en-IN-PrabhatNeural', name: 'Prabhat (English India - Male)', lang: 'en-IN', group: 'English (India)' },
    { id: 'en-US-AriaNeural', name: 'Aria (English US - Female)', lang: 'en-US', group: 'English (Global)' },
    { id: 'en-US-GuyNeural', name: 'Guy (English US - Male)', lang: 'en-US', group: 'English (Global)' },
    { id: 'en-GB-SoniaNeural', name: 'Sonia (English UK - Female)', lang: 'en-GB', group: 'English (Global)' },
    { id: 'mr-IN-AarohiNeural', name: 'Aarohi (Marathi - Female)', lang: 'mr-IN', group: 'Indian Languages' },
    { id: 'mr-IN-ManoharNeural', name: 'Manohar (Marathi - Male)', lang: 'mr-IN', group: 'Indian Languages' },
    { id: 'bn-IN-TanishaaNeural', name: 'Tanishaa (Bengali - Female)', lang: 'bn-IN', group: 'Indian Languages' },
    { id: 'gu-IN-DhwaniNeural', name: 'Dhwani (Gujarati - Female)', lang: 'gu-IN', group: 'Indian Languages' },
    { id: 'ta-IN-PallaviNeural', name: 'Pallavi (Tamil - Female)', lang: 'ta-IN', group: 'Indian Languages' },
    { id: 'te-IN-ShrutiNeural', name: 'Shruti (Telugu - Female)', lang: 'te-IN', group: 'Indian Languages' },
    { id: 'kn-IN-SapnaNeural', name: 'Sapna (Kannada - Female)', lang: 'kn-IN', group: 'Indian Languages' },
    { id: 'ml-IN-SobhanaNeural', name: 'Sobhana (Malayalam - Female)', lang: 'ml-IN', group: 'Indian Languages' },
    { id: 'ur-PK-UzmaNeural', name: 'Uzma (Urdu - Female)', lang: 'ur-PK', group: 'Indian Languages' },
    { id: 'es-ES-ElviraNeural', name: 'Elvira (Spanish)', lang: 'es-ES', group: 'International' },
    { id: 'fr-FR-DeniseNeural', name: 'Denise (French)', lang: 'fr-FR', group: 'International' },
    { id: 'de-DE-KatjaNeural', name: 'Katja (German)', lang: 'de-DE', group: 'International' },
    { id: 'ar-SA-ZariyahNeural', name: 'Zariyah (Arabic)', lang: 'ar-SA', group: 'International' },
    { id: 'ja-JP-NanamiNeural', name: 'Nanami (Japanese)', lang: 'ja-JP', group: 'International' }
  ];

  window.SunoConfig = {
    DEFAULT_SETTINGS,
    getSettings,
    saveSettings,
    FALLBACK_NATURAL_VOICES
  };
})(window);
