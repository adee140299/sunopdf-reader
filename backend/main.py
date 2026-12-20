"""
SunoPDF — Free Multi-Language Natural TTS Backend
Uses Microsoft Edge Neural Voices via `edge-tts` (no API key, free).
Streams real MP3 audio so Android & iPhone keep playing with the screen OFF / locked.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import re
import secrets
from collections import OrderedDict
from datetime import datetime, timezone
from typing import AsyncGenerator, Optional
from urllib.parse import quote

import aiohttp
import edge_tts
from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

app = FastAPI(
    title="SunoPDF TTS API",
    version="1.0.0",
    description="Free Edge-like Neural Read Aloud backend (Hindi, English & multi-language).",
)

# Allow calls from GitHub Pages, Vercel, Cloudflare Pages, localhost, etc.
ALLOWED_ORIGINS = os.getenv("ALLOWED_ORIGINS", "*").split(",")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in ALLOWED_ORIGINS if o.strip()] or ["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

# Small in-memory LRU cache so replaying a sentence/page is instant and saves bandwidth.
MAX_CACHE_ITEMS = int(os.getenv("TTS_CACHE_ITEMS", "40"))
MAX_CACHE_BYTES = int(os.getenv("TTS_CACHE_MB", "48")) * 1024 * 1024
_audio_cache: OrderedDict[str, bytes] = OrderedDict()
_cache_size_bytes = 0

# Curated high-quality neural voices (Hindi & English featured first).
CURATED_VOICES = [
    # Hindi (Primary)
    {"id": "hi-IN-SwaraNeural", "name": "Swara (Hindi - Female)", "lang": "hi-IN", "gender": "Female", "group": "Hindi"},
    {"id": "hi-IN-MadhurNeural", "name": "Madhur (Hindi - Male)", "lang": "hi-IN", "gender": "Male", "group": "Hindi"},
    # English - India (Primary)
    {"id": "en-IN-NeerjaNeural", "name": "Neerja (English India - Female)", "lang": "en-IN", "gender": "Female", "group": "English (India)"},
    {"id": "en-IN-NeerjaExpressiveNeural", "name": "Neerja Expressive (English India - Female)", "lang": "en-IN", "gender": "Female", "group": "English (India)"},
    {"id": "en-IN-PrabhatNeural", "name": "Prabhat (English India - Male)", "lang": "en-IN", "gender": "Male", "group": "English (India)"},
    # English - Global
    {"id": "en-US-AriaNeural", "name": "Aria (English US - Female)", "lang": "en-US", "gender": "Female", "group": "English (Global)"},
    {"id": "en-US-GuyNeural", "name": "Guy (English US - Male)", "lang": "en-US", "gender": "Male", "group": "English (Global)"},
    {"id": "en-GB-SoniaNeural", "name": "Sonia (English UK - Female)", "lang": "en-GB", "gender": "Female", "group": "English (Global)"},
    # Other Indian Languages
    {"id": "mr-IN-AarohiNeural", "name": "Aarohi (Marathi - Female)", "lang": "mr-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "mr-IN-ManoharNeural", "name": "Manohar (Marathi - Male)", "lang": "mr-IN", "gender": "Male", "group": "Indian Languages"},
    {"id": "bn-IN-TanishaaNeural", "name": "Tanishaa (Bengali - Female)", "lang": "bn-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "gu-IN-DhwaniNeural", "name": "Dhwani (Gujarati - Female)", "lang": "gu-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "ta-IN-PallaviNeural", "name": "Pallavi (Tamil - Female)", "lang": "ta-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "te-IN-ShrutiNeural", "name": "Shruti (Telugu - Female)", "lang": "te-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "kn-IN-SapnaNeural", "name": "Sapna (Kannada - Female)", "lang": "kn-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "ml-IN-SobhanaNeural", "name": "Sobhana (Malayalam - Female)", "lang": "ml-IN", "gender": "Female", "group": "Indian Languages"},
    {"id": "ur-PK-UzmaNeural", "name": "Uzma (Urdu - Female)", "lang": "ur-PK", "gender": "Female", "group": "Indian Languages"},
    # Global Languages
    {"id": "es-ES-ElviraNeural", "name": "Elvira (Spanish - Female)", "lang": "es-ES", "gender": "Female", "group": "International"},
    {"id": "fr-FR-DeniseNeural", "name": "Denise (French - Female)", "lang": "fr-FR", "gender": "Female", "group": "International"},
    {"id": "de-DE-KatjaNeural", "name": "Katja (German - Female)", "lang": "de-DE", "gender": "Female", "group": "International"},
    {"id": "ar-SA-ZariyahNeural", "name": "Zariyah (Arabic - Female)", "lang": "ar-SA", "gender": "Female", "group": "International"},
    {"id": "ja-JP-NanamiNeural", "name": "Nanami (Japanese - Female)", "lang": "ja-JP", "gender": "Female", "group": "International"},
]

DEVANAGARI_RE = re.compile(r"[\u0900-\u097F]")
BENGALI_RE = re.compile(r"[\u0980-\u09FF]")
GUJARATI_RE = re.compile(r"[\u0A80-\u0AFF]")
TAMIL_RE = re.compile(r"[\u0B80-\u0BFF]")
TELUGU_RE = re.compile(r"[\u0C00-\u0C7F]")
KANNADA_RE = re.compile(r"[\u0C80-\u0CFF]")
MALAYALAM_RE = re.compile(r"[\u0D00-\u0D7F]")
ARABIC_RE = re.compile(r"[\u0600-\u06FF]")
JAPANESE_RE = re.compile(r"[\u3040-\u30FF\u4E00-\u9FFF]")


def detect_voice_for_text(text: str, preferred_hi: str, preferred_en: str) -> str:
    """Auto-pick the best neural voice based on script (Hindi/Indian/English/Global)."""
    if DEVANAGARI_RE.search(text):
        return preferred_hi
    if BENGALI_RE.search(text):
        return "bn-IN-TanishaaNeural"
    if GUJARATI_RE.search(text):
        return "gu-IN-DhwaniNeural"
    if TAMIL_RE.search(text):
        return "ta-IN-PallaviNeural"
    if TELUGU_RE.search(text):
        return "te-IN-ShrutiNeural"
    if KANNADA_RE.search(text):
        return "kn-IN-SapnaNeural"
    if MALAYALAM_RE.search(text):
        return "ml-IN-SobhanaNeural"
    if ARABIC_RE.search(text):
        return "ur-PK-UzmaNeural"
    if JAPANESE_RE.search(text):
        return "ja-JP-NanamiNeural"
    return preferred_en


def speed_to_edge_rate(speed: float) -> str:
    """Convert numeric speed (0.5 - 2.5) to edge-tts rate string like '+25%' or '-15%'."""
    clamped = max(0.5, min(2.5, float(speed)))
    pct = round((clamped - 1.0) * 100)
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


def clean_text(text: str) -> str:
    text = re.sub(r"\s+", " ", (text or "").strip())
    if not text:
        return ""
    if DEVANAGARI_RE.search(text):
        # Fix common OCR/PDF Devanagari glitches before speech synthesis
        text = re.sub(r"\s+([\u0900-\u0903\u093A-\u094F\u0951-\u0957\u0962-\u0963])", r"\1", text)
        text = re.sub(r"\u094D\s+", "\u094D", text)
        text = re.sub(r"([\u0900-\u097F])\s*\|", r"\1।", text)
        text = re.sub(r"\|(?=\s|$)", "।", text)
        # Natural spoken Hindi abbreviations
        text = re.sub(r"\bडॉ\.\s*", "डॉक्टर ", text)
        text = re.sub(r"\bप्रो\.\s*", "प्रोफेसर ", text)
        text = re.sub(r"\bस्व\.\s*", "स्वर्गीय ", text)
        text = re.sub(r"\bक्र\.\s*", "क्रमांक ", text)
        # Clean noisy OCR double punctuation / stray dashes
        text = re.sub(r"\s*--+\s*", " — ", text)
        text = re.sub(r"([।?!,])\s*\1+", r"\1", text)
        text = re.sub(r"\s+([।?!,])", r"\1", text)
        text = re.sub(r"\s+", " ", text).strip()
    return text


def cache_get(key: str) -> Optional[bytes]:
    if key in _audio_cache:
        _audio_cache.move_to_end(key)
        return _audio_cache[key]
    return None


def cache_set(key: str, data: bytes) -> None:
    global _cache_size_bytes
    if not data or len(data) > 6 * 1024 * 1024:
        return
    if key in _audio_cache:
        _cache_size_bytes -= len(_audio_cache.pop(key))
    _audio_cache[key] = data
    _cache_size_bytes += len(data)
    while len(_audio_cache) > MAX_CACHE_ITEMS or _cache_size_bytes > MAX_CACHE_BYTES:
        _, old = _audio_cache.popitem(last=False)
        _cache_size_bytes -= len(old)


async def synthesize_mp3_bytes(text: str, voice: str, rate: str, pitch: str = "+0Hz") -> bytes:
    """Synthesize text into MP3 bytes using edge-tts."""
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)
    chunks: list[bytes] = []
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio":
            chunks.append(chunk["data"])
    return b"".join(chunks)


def split_by_script_runs(text: str, preferred_hi: str, preferred_en: str) -> list[tuple[str, str]]:
    """
    Split mixed Hindi + English text into logical runs so each segment uses the right voice.
    Only splits on sentence-like boundaries so speech stays natural and smooth.
    """
    parts = re.split(r"(?<=[।.!?])\s+", text)
    runs: list[tuple[str, str]] = []
    for part in parts:
        p = clean_text(part)
        if not p:
            continue
        v = detect_voice_for_text(p, preferred_hi, preferred_en)
        if runs and runs[-1][1] == v:
            runs[-1] = (f"{runs[-1][0]} {p}", v)
        else:
            runs.append((p, v))
    return runs


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=12000)
    voice: str = Field(default="auto")
    hi_voice: str = Field(default="hi-IN-SwaraNeural")
    en_voice: str = Field(default="en-IN-NeerjaNeural")
    rate: float = Field(default=1.0, ge=0.5, le=2.5)
    pitch: str = Field(default="+0Hz")


class TTSTimedRequest(BaseModel):
    segments: list[str] = Field(..., min_length=1, max_length=250)
    voice: str = Field(default="auto")
    hi_voice: str = Field(default="hi-IN-SwaraNeural")
    en_voice: str = Field(default="en-IN-NeerjaNeural")
    rate: float = Field(default=1.0, ge=0.5, le=2.5)
    pitch: str = Field(default="+0Hz")
    include_words: bool = Field(default=True)


class MathpixOCRRequest(BaseModel):
    image_data: str = Field(..., min_length=32, max_length=1_900_000)


_ocr_usage_day = ""
_ocr_requests_today = 0


def _decode_ocr_image(image_data: str) -> tuple[str, bytes]:
    match = re.fullmatch(
        r"data:(image/jpeg|image/png|image/webp);base64,([A-Za-z0-9+/]+={0,2})",
        image_data,
    )
    if not match:
        raise HTTPException(status_code=400, detail="Provide a JPEG, PNG, or WebP page image.")

    try:
        image_bytes = base64.b64decode(match.group(2), validate=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="The page image is not valid base64.") from exc

    if not image_bytes or len(image_bytes) > 1_400_000:
        raise HTTPException(status_code=413, detail="Page image exceeds the OCR size limit.")
    mime_type = match.group(1)
    if mime_type == "image/jpeg":
        valid_signature = image_bytes.startswith(b"\xff\xd8\xff")
    elif mime_type == "image/png":
        valid_signature = image_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    else:
        valid_signature = image_bytes.startswith(b"RIFF") and image_bytes[8:12] == b"WEBP"
    if not valid_signature:
        raise HTTPException(status_code=400, detail="Page image content does not match its format.")
    return match.group(1), image_bytes


def _reserve_ocr_request(daily_limit: int) -> bool:
    global _ocr_usage_day, _ocr_requests_today
    today = datetime.now(timezone.utc).date().isoformat()
    if today != _ocr_usage_day:
        _ocr_usage_day = today
        _ocr_requests_today = 0
    if _ocr_requests_today >= daily_limit:
        return False
    _ocr_requests_today += 1
    return True


# Cached timed JSON payloads (separate LRU to keep memory bounded on free Render 512MB tier)
_timed_cache: OrderedDict[str, dict] = OrderedDict()
MAX_TIMED_CACHE_ITEMS = 10


def _norm_token(s: str) -> str:
    return re.sub(r"[^\w\u0900-\u0DFF\u0600-\u06FF]+", "", (s or "").lower())


async def synthesize_run_with_boundaries(
    text: str, voice: str, rate: str, pitch: str = "+0Hz", include_words: bool = True
) -> tuple[bytes, list[dict]]:
    """Synthesize text with 1 automatic retry on transient edge-tts hiccups (prevents Hindi freezes!)."""
    boundary_mode = "WordBoundary" if include_words else "SentenceBoundary"
    last_exc = None
    for attempt in range(2):
        try:
            communicate = edge_tts.Communicate(
                text=text, voice=voice, rate=rate, pitch=pitch, boundary=boundary_mode
            )
            chunks: list[bytes] = []
            boundaries: list[dict] = []
            async for chunk in communicate.stream():
                ctype = chunk.get("type")
                if ctype == "audio":
                    chunks.append(chunk["data"])
                elif ctype in ("WordBoundary", "SentenceBoundary"):
                    start = chunk.get("offset", 0) / 10_000_000
                    dur = chunk.get("duration", 0) / 10_000_000
                    boundaries.append({
                        "type": ctype,
                        "start": start,
                        "end": start + dur,
                        "text": chunk.get("text", ""),
                    })
            audio_bytes = b"".join(chunks)
            if audio_bytes:
                return audio_bytes, boundaries
            last_exc = RuntimeError("Empty audio stream from TTS")
        except Exception as exc:
            last_exc = exc
        if attempt == 0:
            await asyncio.sleep(0.25)
    raise last_exc or RuntimeError("TTS synthesis failed")


def map_word_boundaries_to_segments_and_words(
    seg_indices: list[int],
    seg_texts: list[str],
    boundaries: list[dict],
    base_offset: float,
    run_duration: float,
) -> tuple[list[dict], list[dict]]:
    """
    Map edge-tts WordBoundary events onto exact (segment_index, word_index) pairs.
    Returns (segment_timings, word_timings).
    """
    flat_words: list[tuple[int, int, str]] = []
    for seg_idx, seg_text in zip(seg_indices, seg_texts):
        tokens = seg_text.split()
        for w_idx, tok in enumerate(tokens):
            flat_words.append((seg_idx, w_idx, tok))

    word_timings: list[dict] = []
    seg_span: dict[int, list[float]] = {}

    if boundaries and flat_words:
        # Match sequentially with a small lookahead window so punctuation/splits never desync
        b_ptr = 0
        for seg_idx, w_idx, tok in flat_words:
            ntok = _norm_token(tok)
            matched = None
            if ntok:
                search_limit = min(len(boundaries), b_ptr + 6)
                for j in range(b_ptr, search_limit):
                    bt = _norm_token(boundaries[j]["text"])
                    if not bt:
                        continue
                    if bt == ntok or bt in ntok or ntok in bt:
                        matched = boundaries[j]
                        b_ptr = j + 1
                        break
            if matched:
                s = round(base_offset + matched["start"], 3)
                e = round(base_offset + matched["end"], 3)
                word_timings.append({"seg": seg_idx, "w": w_idx, "start": s, "end": e})
                if seg_idx not in seg_span:
                    seg_span[seg_idx] = [s, e]
                else:
                    seg_span[seg_idx][0] = min(seg_span[seg_idx][0], s)
                    seg_span[seg_idx][1] = max(seg_span[seg_idx][1], e)

    # Ensure every segment gets smooth start/end timestamps
    seg_timings = map_boundaries_to_segments(seg_indices, seg_texts, [], base_offset, run_duration)
    for st in seg_timings:
        if st["index"] in seg_span:
            st["start"] = seg_span[st["index"]][0]
            st["end"] = seg_span[st["index"]][1]

    return seg_timings, word_timings


def map_boundaries_to_segments(
    seg_indices: list[int],
    seg_texts: list[str],
    boundaries: list[dict],
    base_offset: float,
    run_duration: float,
) -> list[dict]:
    """
    Map edge-tts SentenceBoundary events back onto our exact PDF segment indices.
    Falls back cleanly to character-weighted interpolation if boundary count differs.
    """
    count = len(seg_indices)
    if count == 0:
        return []
    if count == 1:
        return [{"index": seg_indices[0], "start": round(base_offset, 3), "end": round(base_offset + run_duration, 3)}]

    # If edge-tts produced matching boundary events 1:1, use exact timestamps!
    if len(boundaries) == count:
        return [
            {
                "index": seg_indices[i],
                "start": round(base_offset + boundaries[i]["start"], 3),
                "end": round(base_offset + boundaries[i]["end"], 3),
            }
            for i in range(count)
        ]

    # Otherwise map each segment by its proportional character position within the spoken run
    # anchored against actual boundary start/end span for high accuracy.
    if boundaries:
        span_start = boundaries[0]["start"]
        span_end = max(boundaries[-1]["end"], span_start + 0.1)
    else:
        span_start = 0.0
        span_end = max(run_duration, 0.1)

    total_chars = sum(max(1, len(t)) for t in seg_texts)
    cur = 0
    timings: list[dict] = []
    span_len = span_end - span_start
    for idx, t in zip(seg_indices, seg_texts):
        seg_len = max(1, len(t))
        s = span_start + (cur / total_chars) * span_len
        cur += seg_len
        e = span_start + (cur / total_chars) * span_len
        timings.append({
            "index": idx,
            "start": round(base_offset + s, 3),
            "end": round(base_offset + e, 3),
        })
    return timings


# Small LRU cache for word dictionary lookups (free Hindi + English meanings)
_dict_cache: OrderedDict[str, dict] = OrderedDict()
MAX_DICT_CACHE_ITEMS = 300


def _clean_lookup_word(raw: str) -> str:
    s = re.sub(r"\s+", " ", (raw or "").strip())
    # Strip surrounding quotes/punctuation while keeping Devanagari matras intact
    s = re.sub(r"^[\"'“”‘’()[\]{},.;:!?।—–\-]+|[\"'“”‘’()[\]{},.;:!?।—–\-]+$", "", s)
    return s.strip()[:80]


def _clean_gloss(text: str) -> str:
    return re.sub(r"^[.,;:'\"“”‘’\-—–\s]+|[,;।.:\-—–\s]+$", "", (text or "").strip()).strip()


def _is_valid_word_gloss(gloss: str, tl: str, input_lower: str) -> bool:
    if not gloss or gloss.lower() == input_lower:
        return False
    if len(gloss) > 34 or len(gloss.split()) > 4:
        return False
    if tl == "hi" and not DEVANAGARI_RE.search(gloss):
        return False
    if tl == "en" and (not re.search(r"[a-zA-Z]", gloss) or DEVANAGARI_RE.search(gloss)):
        return False
    return True


def _english_stem_candidates(word: str) -> list[str]:
    base = (word or "").lower().strip()
    cands = [base]

    def add(s: str):
        if s and len(s) >= 2 and s not in cands:
            cands.append(s)

    if len(base) > 4 and base.endswith("ies"):
        add(base[:-3] + "y")
    if len(base) > 3 and base.endswith("es"):
        add(base[:-2])
    if len(base) > 3 and base.endswith("s"):
        add(base[:-1])
    if len(base) > 4 and base.endswith("ied"):
        add(base[:-3] + "y")
    if len(base) > 3 and base.endswith("ed"):
        stem = base[:-2]
        add(stem)
        add(base[:-1])
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            add(stem[:-1])
    if len(base) > 4 and base.endswith("ing"):
        stem = base[:-3]
        add(stem)
        add(stem + "e")
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            add(stem[:-1])
    return cands


async def _fetch_translate(session: aiohttp.ClientSession, text: str, sl: str, tl: str) -> str:
    """Return exact single-word dictionary meanings (never sentence translations)."""
    q_lower = text.lower().strip()
    # 1. Google dict-chrome-ex endpoint (returns exact POS-tagged dictionary glosses)
    try:
        url = (
            f"https://clients5.google.com/translate_a/single"
            f"?client=dict-chrome-ex&sl={sl}&tl={tl}&dt=t&dt=bd&q={quote(text)}"
        )
        async with session.get(url, timeout=aiohttp.ClientTimeout(total=4)) as resp:
            if resp.status == 200:
                data = await resp.json(content_type=None)
                if isinstance(data, list) and data:
                    primary_raw = "".join(part[0] for part in (data[0] or []) if part and part[0])
                    primary = _clean_gloss(primary_raw)
                    glosses: list[str] = []
                    seen: set[str] = set()

                    def push(term: str):
                        g = _clean_gloss(term)
                        k = g.lower()
                        if _is_valid_word_gloss(g, tl, q_lower) and k not in seen:
                            seen.add(k)
                            glosses.append(g)

                    if primary:
                        push(primary)
                    if len(data) > 1 and isinstance(data[1], list):
                        tagged = [g for g in data[1] if isinstance(g, list) and len(g) > 1 and g[0] and isinstance(g[1], list)]
                        untagged = [g for g in data[1] if isinstance(g, list) and len(g) > 1 and not g[0] and isinstance(g[1], list)]
                        for group in tagged[:2]:
                            for term in group[1][:4]:
                                if isinstance(term, str):
                                    push(term)
                        if len(glosses) < 3 and (tl == "hi" or not tagged):
                            for group in untagged[:1]:
                                for term in group[1][:3]:
                                    if tl == "en" and glosses:
                                        break
                                    if isinstance(term, str):
                                        push(term)
                    if glosses:
                        return ", ".join(glosses[:4])
    except Exception:
        pass

    # 2. Fallback: MyMemory (exact single-word matches first, reject sentences & wrong script)
    try:
        url = f"https://api.mymemory.translated.net/get?q={quote(text)}&langpair={sl}|{tl}"
        async with session.get(url, timeout=aiohttp.ClientTimeout(total=6)) as resp:
            if resp.status == 200:
                data = await resp.json(content_type=None)
                cands: list[str] = []
                seen_m: set[str] = set()

                def push_m(val: str):
                    g = _clean_gloss(val)
                    k = g.lower()
                    if _is_valid_word_gloss(g, tl, q_lower) and k not in seen_m:
                        seen_m.add(k)
                        cands.append(g)

                for m in (data or {}).get("matches") or []:
                    if isinstance(m, dict) and _clean_gloss(m.get("segment") or "").lower() == q_lower:
                        push_m(m.get("translation") or "")
                push_m(((data or {}).get("responseData") or {}).get("translatedText") or "")
                if cands:
                    return ", ".join(cands[:3])
    except Exception:
        pass
    return ""


async def _fetch_english_definition(session: aiohttp.ClientSession, word: str) -> dict:
    """Fetch rich English definition, phonetic, POS, example & synonyms from dictionaryapi.dev."""
    lookup = word.lower().strip()
    if not lookup or " " in lookup:
        return {}
    candidates = _english_stem_candidates(lookup)

    for cand in candidates:
        try:
            url = f"https://api.dictionaryapi.dev/api/v2/entries/en/{quote(cand)}"
            async with session.get(url, timeout=aiohttp.ClientTimeout(total=6)) as resp:
                if resp.status != 200:
                    continue
                data = await resp.json(content_type=None)
                if not isinstance(data, list) or not data:
                    continue
                entry = data[0]
                phonetic = entry.get("phonetic") or ""
                if not phonetic:
                    for p in entry.get("phonetics") or []:
                        if isinstance(p, dict) and p.get("text"):
                            phonetic = p["text"]
                            break
                meanings = entry.get("meanings") or []
                pos = ""
                definition = ""
                example = ""
                synonyms: list[str] = []
                for m in meanings:
                    if not isinstance(m, dict):
                        continue
                    defs = m.get("definitions") or []
                    if defs and not definition:
                        pos = m.get("partOfSpeech") or ""
                        definition = defs[0].get("definition") or ""
                    # Scan ALL definitions across ALL meanings for a real English example sentence
                    if not example:
                        for d in defs:
                            ex = (d.get("example") or "").strip() if isinstance(d, dict) else ""
                            if 12 <= len(ex) <= 160:
                                example = ex
                                break
                    for s in (m.get("synonyms") or [])[:4]:
                        if s not in synonyms:
                            synonyms.append(s)
                if definition:
                    return {
                        "phonetic": phonetic,
                        "part_of_speech": pos,
                        "english_meaning": definition,
                        "example": example,
                        "synonyms": synonyms[:4],
                    }
        except Exception:
            continue
    return {}


@app.get("/define")
async def define_word(word: str = Query(..., min_length=1, max_length=100)):
    """Return BOTH Hindi & English meanings for any selected English or Hindi word/phrase."""
    cleaned = _clean_lookup_word(word)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Word is empty.")

    cache_key = cleaned.lower()
    if cache_key in _dict_cache:
        _dict_cache.move_to_end(cache_key)
        return JSONResponse(content=_dict_cache[cache_key])

    is_hindi = bool(DEVANAGARI_RE.search(cleaned))
    result = {
        "word": cleaned,
        "source_lang": "hi" if is_hindi else "en",
        "hindi_meaning": "",
        "english_meaning": "",
        "part_of_speech": "",
        "phonetic": "",
        "example": "",
        "synonyms": [],
    }

    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; SunoPDF/2.16; +https://adee140299.github.io/sunopdf-reader/)",
        "Accept": "application/json",
    }
    async with aiohttp.ClientSession(headers=headers) as session:
        if is_hindi:
            # Hindi word -> English translation + English definition + Hindi synonyms
            en_trans = await _fetch_translate(session, cleaned, "hi", "en")
            if en_trans:
                primary_en = en_trans.split(",")[0].strip()
                en_def, hi_gloss = await asyncio.gather(
                    _fetch_english_definition(session, primary_en),
                    _fetch_translate(session, primary_en, "en", "hi"),
                )
                result["hindi_meaning"] = hi_gloss or cleaned
                if en_def.get("english_meaning"):
                    result["english_meaning"] = f"{en_trans} — {en_def['english_meaning']}"
                    result["part_of_speech"] = en_def.get("part_of_speech", "")
                    result["phonetic"] = en_def.get("phonetic", "")
                    result["example"] = en_def.get("example", "")
                    result["synonyms"] = en_def.get("synonyms", [])
                else:
                    result["english_meaning"] = en_trans
            else:
                result["hindi_meaning"] = cleaned
        else:
            # English word -> parallel Hindi meaning + rich English definition
            hi_trans, en_def = await asyncio.gather(
                _fetch_translate(session, cleaned, "en", "hi"),
                _fetch_english_definition(session, cleaned),
            )
            result["hindi_meaning"] = hi_trans
            result["english_meaning"] = en_def.get("english_meaning", "")
            result["part_of_speech"] = en_def.get("part_of_speech", "")
            result["phonetic"] = en_def.get("phonetic", "")
            result["example"] = en_def.get("example", "")
            result["synonyms"] = en_def.get("synonyms", [])

    if result["hindi_meaning"] or result["english_meaning"]:
        _dict_cache[cache_key] = result
        while len(_dict_cache) > MAX_DICT_CACHE_ITEMS:
            _dict_cache.popitem(last=False)

    return JSONResponse(content=result)


@app.get("/")
def root():
    return {
        "app": "SunoPDF TTS Backend",
        "status": "ok",
        "endpoints": [
            "/health", "/voices", "/tts", "/tts/timed", "/tts/stream", "/define",
            "/ocr/status", "/ocr/mathpix",
        ],
    }


@app.get("/health")
def health():
    return {"status": "ok", "cache_items": len(_audio_cache)}


@app.get("/ocr/status")
def mathpix_ocr_status():
    configured = all(
        os.getenv(name, "").strip()
        for name in ("MATHPIX_APP_ID", "MATHPIX_APP_KEY", "OCR_ACCESS_TOKEN")
    )
    return JSONResponse(
        content={"enabled": configured, "provider": "Mathpix" if configured else None},
        headers={"Cache-Control": "no-store"},
    )


@app.post("/ocr/mathpix")
async def mathpix_ocr(
    req: MathpixOCRRequest,
    authorization: Optional[str] = Header(default=None),
):
    """Send only a user-approved page image to Mathpix; never accept a complete PDF."""
    app_id = os.getenv("MATHPIX_APP_ID", "").strip()
    app_key = os.getenv("MATHPIX_APP_KEY", "").strip()
    access_token = os.getenv("OCR_ACCESS_TOKEN", "").strip()
    if not app_id or not app_key or not access_token:
        raise HTTPException(
            status_code=503,
            detail="Cloud OCR is not configured on this server.",
        )

    expected_authorization = f"Bearer {access_token}"
    if not authorization or not secrets.compare_digest(authorization, expected_authorization):
        raise HTTPException(status_code=401, detail="Cloud OCR access token is missing or invalid.")

    _decode_ocr_image(req.image_data)
    try:
        daily_limit = int(os.getenv("OCR_DAILY_LIMIT", "20"))
    except ValueError as exc:
        raise HTTPException(status_code=503, detail="Cloud OCR server limit is misconfigured.") from exc
    if daily_limit < 1 or daily_limit > 1000:
        raise HTTPException(status_code=503, detail="Cloud OCR daily limit must be between 1 and 1000.")
    if not _reserve_ocr_request(daily_limit):
        raise HTTPException(status_code=429, detail="Cloud OCR daily request limit reached.")

    payload = {
        "src": req.image_data,
        "formats": ["text"],
        "metadata": {"improve_mathpix": False},
    }
    timeout = aiohttp.ClientTimeout(total=25)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(
                "https://api.mathpix.com/v3/text",
                headers={"app_id": app_id, "app_key": app_key},
                json=payload,
            ) as response:
                if response.status >= 400:
                    raise HTTPException(
                        status_code=502,
                        detail=f"Mathpix OCR request failed (HTTP {response.status}).",
                    )
                result = await response.json(content_type=None)
    except HTTPException:
        raise
    except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
        raise HTTPException(status_code=502, detail="Mathpix OCR service is unavailable.") from exc

    text = result.get("text") if isinstance(result, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=502, detail="Mathpix did not return readable text.")

    return JSONResponse(
        content={
            "text": text[:60_000],
            "confidence": result.get("confidence"),
            "is_handwritten": result.get("is_handwritten"),
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/voices")
async def list_voices(all_voices: bool = Query(default=False, alias="all")):
    """Return curated Hindi/English/Multi-language voices (or full Microsoft list with ?all=true)."""
    if not all_voices:
        return {"voices": CURATED_VOICES}
    try:
        voices = await edge_tts.list_voices()
        simplified = [
            {
                "id": v["ShortName"],
                "name": f"{v.get('FriendlyName', v['ShortName'])}",
                "lang": v["Locale"],
                "gender": v.get("Gender", ""),
                "group": v["Locale"],
            }
            for v in voices
        ]
        return {"voices": simplified}
    except Exception as exc:
        return JSONResponse(status_code=502, content={"error": str(exc), "voices": CURATED_VOICES})


@app.post("/tts")
async def tts_post(req: TTSRequest):
    """Synthesize text (single sentence or whole page) to a single MP3 file."""
    text = clean_text(req.text)
    if not text:
        raise HTTPException(status_code=400, detail="Text is empty.")

    rate_str = speed_to_edge_rate(req.rate)
    cache_key = hashlib.sha256(
        f"{req.voice}|{req.hi_voice}|{req.en_voice}|{rate_str}|{req.pitch}|{text}".encode("utf-8")
    ).hexdigest()

    cached = cache_get(cache_key)
    if cached:
        return Response(
            content=cached,
            media_type="audio/mpeg",
            headers={"Cache-Control": "public, max-age=86400", "X-Cache": "HIT"},
        )

    try:
        if req.voice == "auto":
            runs = split_by_script_runs(text, req.hi_voice, req.en_voice)
            # Concatenate MP3 frames from each language run seamlessly
            mp3_parts: list[bytes] = []
            for segment_text, seg_voice in runs:
                part_bytes = await synthesize_mp3_bytes(segment_text, seg_voice, rate_str, req.pitch)
                if part_bytes:
                    mp3_parts.append(part_bytes)
            audio_bytes = b"".join(mp3_parts)
        else:
            audio_bytes = await synthesize_mp3_bytes(text, req.voice, rate_str, req.pitch)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Natural voice synthesis failed: {exc}")

    if not audio_bytes:
        raise HTTPException(status_code=502, detail="No audio returned by TTS service.")

    cache_set(cache_key, audio_bytes)
    return Response(
        content=audio_bytes,
        media_type="audio/mpeg",
        headers={"Cache-Control": "public, max-age=86400", "X-Cache": "MISS"},
    )


@app.post("/tts/timed")
async def tts_timed_post(req: TTSTimedRequest):
    """
    Synthesize an ordered list of PDF segments (sentences or visual lines) into ONE continuous
    MP3 (ideal for Android & iPhone lock-screen playback) AND return exact per-segment timing
    timestamps for Edge-style live line highlighting on the PDF page.
    """
    cleaned_pairs = [(i, clean_text(s)) for i, s in enumerate(req.segments)]
    cleaned_pairs = [(i, s) for i, s in cleaned_pairs if s]
    if not cleaned_pairs:
        raise HTTPException(status_code=400, detail="All segments are empty.")

    joined_len = sum(len(s) for _, s in cleaned_pairs)
    if joined_len > 14000:
        raise HTTPException(status_code=400, detail="Page text too long for single batch.")

    rate_str = speed_to_edge_rate(req.rate)
    cache_key = hashlib.sha256(
        f"timed|{req.include_words}|{req.voice}|{req.hi_voice}|{req.en_voice}|{rate_str}|{req.pitch}|{'||'.join(s for _, s in cleaned_pairs)}".encode("utf-8")
    ).hexdigest()

    if cache_key in _timed_cache:
        _timed_cache.move_to_end(cache_key)
        return JSONResponse(content=_timed_cache[cache_key])

    # Group consecutive segments sharing the same resolved neural voice for smooth prosody
    runs: list[dict] = []
    for orig_idx, seg_text in cleaned_pairs:
        v = (
            detect_voice_for_text(seg_text, req.hi_voice, req.en_voice)
            if req.voice == "auto"
            else req.voice
        )
        if runs and runs[-1]["voice"] == v:
            runs[-1]["indices"].append(orig_idx)
            runs[-1]["texts"].append(seg_text)
        else:
            runs.append({"voice": v, "indices": [orig_idx], "texts": [seg_text]})

    mp3_parts: list[bytes] = []
    all_timings: list[dict] = []
    all_word_timings: list[dict] = []
    elapsed_sec = 0.0

    try:
        # Synthesize all language runs IN PARALLEL for much faster Hindi+English response!
        run_results = await asyncio.gather(*[
            synthesize_run_with_boundaries(
                " ".join(run["texts"]), run["voice"], rate_str, req.pitch, include_words=req.include_words
            )
            for run in runs
        ])
        for run, (run_bytes, boundaries) in zip(runs, run_results):
            if not run_bytes:
                continue
            # edge-tts outputs 48 kbps CBR mono MP3 => exact 6000 bytes/sec
            run_duration = len(run_bytes) / 6000.0
            if req.include_words:
                run_timings, run_words = map_word_boundaries_to_segments_and_words(
                    run["indices"], run["texts"], boundaries, elapsed_sec, run_duration
                )
                all_word_timings.extend(run_words)
            else:
                run_timings = map_boundaries_to_segments(
                    run["indices"], run["texts"], boundaries, elapsed_sec, run_duration
                )
            all_timings.extend(run_timings)
            mp3_parts.append(run_bytes)
            elapsed_sec += run_duration
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Natural voice synthesis failed: {exc}")

    audio_bytes = b"".join(mp3_parts)
    if not audio_bytes:
        raise HTTPException(status_code=502, detail="No audio returned by TTS service.")

    payload = {
        "audio_base64": base64.b64encode(audio_bytes).decode("ascii"),
        "mime_type": "audio/mpeg",
        "duration_sec": round(elapsed_sec, 3),
        "timings": all_timings,
        "words": all_word_timings,
    }

    _timed_cache[cache_key] = payload
    while len(_timed_cache) > MAX_TIMED_CACHE_ITEMS:
        _timed_cache.popitem(last=False)

    return JSONResponse(content=payload)


@app.get("/tts/stream")
async def tts_get_stream(
    text: str = Query(..., min_length=1, max_length=6000),
    voice: str = Query(default="auto"),
    hi_voice: str = Query(default="hi-IN-SwaraNeural"),
    en_voice: str = Query(default="en-IN-NeerjaNeural"),
    rate: float = Query(default=1.0, ge=0.5, le=2.5),
):
    """
    Direct GET audio URL endpoint — works smoothly with HTML5 <audio src="...">
    on iPhone Safari & Android Chrome even while the screen is locked!
    """
    cleaned = clean_text(text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty.")

    rate_str = speed_to_edge_rate(rate)
    cache_key = hashlib.sha256(
        f"{voice}|{hi_voice}|{en_voice}|{rate_str}|{cleaned}".encode("utf-8")
    ).hexdigest()

    cached = cache_get(cache_key)
    if cached:
        return Response(
            content=cached,
            media_type="audio/mpeg",
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=86400",
                "X-Cache": "HIT",
            },
        )

    async def audio_generator() -> AsyncGenerator[bytes, None]:
        collected = bytearray()
        runs = (
            split_by_script_runs(cleaned, hi_voice, en_voice)
            if voice == "auto"
            else [(cleaned, voice)]
        )
        for seg_text, seg_voice in runs:
            communicate = edge_tts.Communicate(text=seg_text, voice=seg_voice, rate=rate_str)
            async for chunk in communicate.stream():
                if chunk.get("type") == "audio":
                    data = chunk["data"]
                    collected.extend(data)
                    yield data
        if collected:
            cache_set(cache_key, bytes(collected))

    return StreamingResponse(
        audio_generator(),
        media_type="audio/mpeg",
        headers={"Cache-Control": "public, max-age=86400", "X-Cache": "STREAM"},
    )
