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
from collections import OrderedDict
from typing import AsyncGenerator, Optional

import edge_tts
from fastapi import FastAPI, HTTPException, Query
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


@app.get("/")
def root():
    return {
        "app": "SunoPDF TTS Backend",
        "status": "ok",
        "endpoints": ["/health", "/voices", "/tts", "/tts/timed", "/tts/stream"],
    }


@app.get("/health")
def health():
    return {"status": "ok", "cache_items": len(_audio_cache)}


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
