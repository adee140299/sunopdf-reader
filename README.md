# SunoPDF — Free Voice PDF Reader (Hindi & English + Multi-Language)

Microsoft Edge browser jaisa **Read Aloud PDF Reader** — jo **Android & iPhone** dono par chalta hai, **screen OFF / lock hone par bhi audio chalata hai** (Natural MP3 Mode), **Natural + Device/Robotic dono voices** deta hai, aur PDFs ko device par locally store karta hai.

---

## 100% Free Hosting Stack (₹0 / No Credit Card Required)

| Part | Free Platform | Limit / Notes | Credit Card? |
| :--- | :--- | :--- | :--- |
| **Frontend (Mobile App / PWA)** | **Cloudflare Pages** or **GitHub Pages** or **Vercel** | Unlimited personal use, HTTPS | **No** |
| **Natural Voice Backend (`backend/`)** | **Render.com** (Free Web Service) | 512 MB RAM; 15 min idle ke baad sleep hota hai (~30–60s wake time) | **No** |
| **Alternative Backend** | **Hugging Face Spaces** (Docker) | `backend/Dockerfile` included; 48 hr idle sleep | **No** |
| **Device PDF Storage** | **IndexedDB** (built-in) | Phone ke free storage par offline PDFs save hoti hain | **No** |

---

## Key Features Included

- **Dual Voice Engine:**
  - **Natural (Edge AI Neural MP3):** Microsoft Edge jaisi natural Hindi (`Swara`, `Madhur`), English India (`Neerja`, `Prabhat`), English US/UK (`Aria`, `Guy`, `Sonia`), Marathi, Bengali, Gujarati, Tamil, Telugu, Kannada, Malayalam, Urdu, Spanish, French, German, Arabic, Japanese voices — **free via `edge-tts`** (no API key).
  - **Device / Robotic (Offline TTS):** Built-in phone `speechSynthesis`, instant start, 100% offline.
- **Screen OFF / Lock Screen Playback:** Natural Voice Mode real `<audio>` MP3 + **Media Session API** use karta hai (Play / Pause / Next / Prev / Seek ±15s lock screen par dikhte hain). Book title, SunoPDF artwork, and remaining-time metadata are supplied to the system player; Android/iOS still control the native lock-screen layout. **Continuous Page Audio** mode iPhone Safari ko lock screen par pause hone se bachata hai.
- **Auto-Detect Mixed Hindi + English:** Devanagari (`अ-ह`) sentences apne aap Hindi Neural voice se aur English sentences English Neural voice se padhe jaate hain.
- **Local PDF Storage:** PDFs device ke IndexedDB mein rehti hain aur offline available hoti hain. Cloud sync is paused until authenticated, per-user access can be enforced.
- **Library Tools:** Search and folder filters, sort by recently added/title/reading progress, compact mobile layout, and a safer overflow menu for delete.
- **Reader Extras:** Active sentence highlighting, click any sentence to start reading, **auto-resume** last page & sentence, bookmarks, in-PDF search, speed control (`0.75x` – `2.0x`), sleep timer, dark/light theme, Kindle-style estimated time left for the page, next chapter (when the PDF has chapter bookmarks), and whole book at the selected speed. PDF view preserves the complete original page and supports zoom; reflowed Text view removes the PDF layout entirely. A−/A+ font controls are available in Text view, and mobile readers can swipe horizontally or switch back to vertical scrolling. The dismissible time card auto-hides after 7 seconds.
- **Handwritten Notes OCR:** Tesseract.js provides local best-effort OCR, with separate caching for handwriting. You can review and correct recognized text before listening. An optional Mathpix mode can process only the current page after a confirmation; the full PDF is never sent. Handwriting and equations can still need correction.

---

## Folder Structure

```text
voicepdf-reader/
├── render.yaml               # 1-click free Render.com blueprint
├── package.json              # Capacitor native app tooling
├── capacitor.config.json     # Native application ID and web asset directory
├── android/                  # Android Studio project
├── ios/                      # Xcode project
├── resources/                # Native launcher icon and splash artwork
├── backend/
│   ├── main.py               # FastAPI + edge-tts MP3 server
│   ├── requirements.txt      # Python dependencies
│   └── Dockerfile            # Optional Hugging Face / Docker deploy
└── frontend/
    ├── index.html            # Mobile-first PWA UI (Library / Reader / Settings)
    ├── styles.css            # Dark & Light theme, Hindi font support
    ├── config.js             # Voice backend URL and reader preferences
    ├── storage.js            # Local IndexedDB PDF storage
    ├── pdfjs-loader.mjs     # Locally bundled PDF.js module loader
    ├── vendor/               # Pinned, locally served PDF.js and OCR runtimes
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

#### Optional Mathpix OCR for private testing

Mathpix OCR is disabled until configured. To try it on a private test backend:

1. Create a Mathpix account and set `MATHPIX_APP_ID`, `MATHPIX_APP_KEY`, and a long random `OCR_ACCESS_TOKEN` as backend environment secrets. Never put the Mathpix app key in frontend code or commit it.
2. Optionally set `OCR_DAILY_LIMIT` (default: 20 page requests per server process per UTC day).
3. In SunoPDF Settings, enter the same private access token for the current browser tab. On a scanned page, choose **Math OCR** and confirm the prompt. Only a rendered image of that page is sent; OCR text is saved locally and opens in the review editor.
4. The backend sends Mathpix `metadata.improve_mathpix: false`. Mathpix documents that image/result content is not persisted for later retrieval in this mode, while request/billing metadata may still be retained. Review the provider's current privacy and pricing terms before use.

This is a private-testing gate, not public-release authentication: the access token is shared and the daily cap is in-memory. Do not enable this paid OCR endpoint for a public app until login and persistent per-user quotas are added.

### 3. Deploy Free Frontend on GitHub Pages (or Cloudflare Pages / Vercel)
- **GitHub Pages:** Repo → **Settings** → **Pages** → Source: `main` branch (`/frontend` folder or copy contents to root).
- **Cloudflare Pages / Vercel:** Connect repo → Root / Output directory: `frontend` → No build command needed.
- You will get a free HTTPS URL like `https://yourname.github.io/sunopdf-reader/`.

### 4. PDF Storage

PDFs are stored on the current device only. Cloud PDF sync is intentionally disabled because this app does not yet authenticate users or enforce per-user access policies. Previously uploaded files are not deleted by the app; remove them directly from the cloud account where they were stored.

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

## Native Android and iOS Builds

The Android and iOS projects use Capacitor and package the files in `frontend/`; this is separate from the installable PWA described above.

Requirements:
- Node.js 22 or newer and npm.
- Android Studio with the Android SDK and a supported JDK (use the version required by the installed Android Gradle Plugin).
- Xcode on macOS for iOS builds. App Store distribution additionally requires Apple signing credentials.

From this repository root:

```bash
npm ci
npm run cap:sync
npx cap open android
npx cap open ios
```

In Android Studio, create a signed **Android App Bundle (.aab)** from the release build. In Xcode, select a signing team, archive the `App` target, then distribute the archive through App Store Connect. Never commit keystores, signing certificates, or passwords. The provisional application ID is `com.adee140299.sunopdfreader`; choose and freeze the final ID before the first store release.

The native projects include SunoPDF launcher art and an iOS audio background capability. These settings are not proof that lock-screen playback works on every device: test natural and device voices, lock-screen controls, PDF import, OCR, offline reading, and background/resume behavior on physical Android and iOS devices before release.

## Store Submission Readiness

The privacy page at `frontend/privacy.html` is a draft. Replace its developer-contact placeholder and verify the backend, speech provider, OCR-data host, translation, and retention disclosures before publishing it as the public Privacy Policy URL. Complete Google Play Data safety and Apple privacy disclosures from the final production configuration.

Store submission still needs developer-owned work: signed release credentials, store accounts, screenshots and listing text, age/content ratings, account verification, and the platform-specific testing/review steps. Do not bundle copyrighted books unless you own the rights or have permission. The current demo is synthetic sample text.
