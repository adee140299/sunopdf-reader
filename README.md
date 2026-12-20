# SunoPDF — Free Voice PDF Reader (Hindi & English + Multi-Language)

Microsoft Edge browser jaisa **Read Aloud PDF Reader** — jo **Android & iPhone** dono par chalta hai, **screen OFF / lock hone par bhi audio chalata hai** (Natural MP3 Mode), **Natural + Device/Robotic dono voices** deta hai, aur **Device + Cloud dono me PDFs store** karne deta hai.

---

## 100% Free Hosting Stack (₹0 / No Credit Card Required)

| Part | Free Platform | Limit / Notes | Credit Card? |
| :--- | :--- | :--- | :--- |
| **Frontend (Mobile App / PWA)** | **Cloudflare Pages** or **GitHub Pages** or **Vercel** | Unlimited personal use, HTTPS | **No** |
| **Natural Voice Backend (`backend/`)** | **Render.com** (Free Web Service) | 512 MB RAM; 15 min idle ke baad sleep hota hai (~30–60s wake time) | **No** |
| **Alternative Backend** | **Hugging Face Spaces** (Docker) | `backend/Dockerfile` included; 48 hr idle sleep | **No** |
| **Device PDF Storage** | **IndexedDB** (built-in) | Phone ke free storage par offline PDFs save hoti hain | **No** |
| **Cloud PDF Storage (Optional)** | **Supabase Storage** | **1 GB free** storage, 5 GB/month egress (7 din zero activity par auto-pause) | **No** |

> **Important Note:** Firebase Storage ab **Blaze plan (card required)** maangta hai, isliye 100% free bina card setup ke liye **Supabase Storage** use kiya gaya hai.

---

## Key Features Included

- **Dual Voice Engine:**
  - **Natural (Edge AI Neural MP3):** Microsoft Edge jaisi natural Hindi (`Swara`, `Madhur`), English India (`Neerja`, `Prabhat`), English US/UK (`Aria`, `Guy`, `Sonia`), Marathi, Bengali, Gujarati, Tamil, Telugu, Kannada, Malayalam, Urdu, Spanish, French, German, Arabic, Japanese voices — **free via `edge-tts`** (no API key).
  - **Device / Robotic (Offline TTS):** Built-in phone `speechSynthesis`, instant start, 100% offline.
- **Screen OFF / Lock Screen Playback:** Natural Voice Mode real `<audio>` MP3 + **Media Session API** use karta hai (Play / Pause / Next / Prev / Seek ±15s lock screen par dikhte hain). Book title, SunoPDF artwork, and remaining-time metadata are supplied to the system player; Android/iOS still control the native lock-screen layout. **Continuous Page Audio** mode iPhone Safari ko lock screen par pause hone se bachata hai.
- **Auto-Detect Mixed Hindi + English:** Devanagari (`अ-ह`) sentences apne aap Hindi Neural voice se aur English sentences English Neural voice se padhe jaate hain.
- **Hybrid PDF Storage:** Upload karte waqt choose karein — **Device (Offline)**, **Cloud (Supabase Sync)**, ya **Both**.
- **Reader Extras:** Active sentence highlighting, click any sentence to start reading, **auto-resume** last page & sentence, bookmarks, in-PDF search, speed control (`0.75x` – `2.0x`), sleep timer, dark/light theme, Kindle-style estimated time left for the page, next chapter (when the PDF has chapter bookmarks), and whole book at the selected speed. Mobile full-screen keeps PDF pages fitted to screen width; A−/A+ switches to reflowed Text view when needed so the font can change without horizontal overflow. The dismissible time card auto-hides after 7 seconds.

---

## Folder Structure

```text
voicepdf-reader/
├── render.yaml               # 1-click free Render.com blueprint
├── backend/
│   ├── main.py               # FastAPI + edge-tts MP3 server
│   ├── requirements.txt      # Python dependencies
│   └── Dockerfile            # Optional Hugging Face / Docker deploy
└── frontend/
    ├── index.html            # Mobile-first PWA UI (Library / Reader / Settings)
    ├── styles.css            # Dark & Light theme, Hindi font support
    ├── config.js             # Backend URL & Supabase keys (editable in UI)
    ├── storage.js            # IndexedDB + Supabase Storage REST client
    ├── pdf-engine.js         # PDF.js text extractor + Hindi/English splitter
    ├── tts.js                # Dual engine (Natural MP3 + Device TTS + Media Session)
    ├── app.js                # Main app controller
    ├── manifest.json         # Android & iPhone installable app manifest
    ├── sw.js                 # Service worker
    └── icons/icon.svg        # App icon
```

---

## Step-by-Step FREE Deployment

### 1. Push `voicepdf-reader/` to a GitHub Repository
Create a new GitHub repo (e.g. `sunopdf-reader`) and push this folder to `main`.

### 2. Deploy Free Natural Voice Backend on Render.com
1. Go to [render.com](https://render.com) → Sign in with GitHub (no card required).
2. Click **New +** → **Blueprint** (or **Web Service**).
3. Select your repo — Render auto-detects `render.yaml` (`rootDir: backend`).
4. Click **Apply / Deploy**.
5. Copy your live URL (e.g., `https://sunopdf-tts-backend.onrender.com`).

### 3. Deploy Free Frontend on GitHub Pages (or Cloudflare Pages / Vercel)
- **GitHub Pages:** Repo → **Settings** → **Pages** → Source: `main` branch (`/frontend` folder or copy contents to root).
- **Cloudflare Pages / Vercel:** Connect repo → Root / Output directory: `frontend` → No build command needed.
- You will get a free HTTPS URL like `https://yourname.github.io/sunopdf-reader/`.

### 4. (Optional) Enable Free Cloud PDF Sync on Supabase
1. Create a free project at [supabase.com](https://supabase.com) (no card required).
2. Go to **Storage** → **New Bucket** → Name: `pdfs` (keep Public **OFF** or **ON** based on preference; for easiest single-user personal sync with anon key, turn Public **OFF** and add RLS policies below in SQL Editor):
   ```sql
   -- Personal-use policy for bucket `pdfs` (replace with Supabase Auth for multi-user!)
   create policy "Allow anon read pdfs" on storage.objects
     for select using (bucket_id = 'pdfs');
   create policy "Allow anon upload pdfs" on storage.objects
     for insert with check (bucket_id = 'pdfs');
   create policy "Allow anon update pdfs" on storage.objects
     for update using (bucket_id = 'pdfs');
   create policy "Allow anon delete pdfs" on storage.objects
     for delete using (bucket_id = 'pdfs');
   ```
3. Copy **Project URL** and **Anon Public Key** from **Project Settings → API** and paste them inside **SunoPDF → Settings → Cloud PDF Storage**.

> **Security Tip:** If you share your app URL publicly, enable Supabase Auth so other people cannot read/delete your private cloud PDFs.

### 5. Install on Android & iPhone
- Open your hosted HTTPS frontend URL on your phone.
- **Android (Chrome):** Menu `⋮` → **Add to Home Screen / Install App**.
- **iPhone (Safari):** Share button `↑` → **Add to Home Screen**.
- Open **Settings** inside SunoPDF → paste your Render Backend URL → tap **Test Voice Server**.

---

## Run Locally on Your Mac

```bash
# Terminal 1 — Start Python TTS Backend
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000

# Terminal 2 — Start Frontend Static Server
cd frontend
python3 -m http.server 3000
```

Open `http://localhost:3000` in your browser! (Backend URL is already pre-set to `http://localhost:8000`.)

---

## Honest Limitations
- **Unofficial Endpoint:** `edge-tts` uses Microsoft Edge's free online Read Aloud service. It works great for personal use at ₹0, though Microsoft could rate-limit or change it in the future. If that happens, **Device Voice** continues working offline immediately.
- **Render Cold Start:** Free Render sleeps after 15 mins of inactivity; the first play takes ~30–60 seconds to wake up. Once awake, responses are fast and cached in memory.
- **Scanned PDFs:** Photo/image-only PDFs without embedded text require OCR to be read aloud (text-based PDFs work natively).
