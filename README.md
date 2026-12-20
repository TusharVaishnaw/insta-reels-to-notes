# rbsv1 — Instagram Saves → Obsidian Notes + AI Search + Website

Turn your saved Instagram **reels, photos, and carousels** into organized Markdown notes with screenshots, an **AI Q&A assistant (RAG)**, and an optional password-protected website (**Quartz + Cloudflare Pages**).

> Want to know how everything works under the hood, every API/file, and troubleshooting tips? Read **[DETAILS.md](./DETAILS.md)**.

---

## Quick Start

You only ever need to run **one** command — everything else happens in your browser.

```powershell
git clone https://github.com/TusharVaishnaw/insta-reels-to-notes.git
cd rbsv1
pip install -r requirements.txt
python pipeline.py
```

Your browser opens automatically at **http://localhost:8420**.

---

## Getting a Free Gemini API Key

1. Open **https://aistudio.google.com/apikey** and sign in with your Google account.
2. Click **Create API key** (choose a new or existing Google Cloud project).
3. Copy the key (`AIza...`) and paste it into the dashboard's **Settings → API Keys & Paths** tab (or `GEMINI_API_KEYS=` in `.env`).

> **Tip:** You can add multiple free keys separated by commas (`key1,key2,key3`) for faster parallel processing.

---

## Using the Dashboard

1. **Setup tab** — paste your free [Gemini API key(s)](https://aistudio.google.com/apikey) (comma-separated for faster speed) and click **Save Settings**. *(Optional: add a Tavily key for live web search and your Quartz folder path.)*
2. **2nd IG Account tab (recommended)** — upload `cookies_downloader.txt` from a secondary Instagram account so batch downloads don't risk your main account.
3. **Tools / Deploy tab** — click **Download Extension (.zip)**, unzip it, and load it in `chrome://extensions` (*Developer mode → Load unpacked*).
4. **Pipeline tab** — upload your `reels.json` (or trigger it from the extension) and click **Start**. Notes and side-by-side screenshots are saved in `notes/`.
5. **Failed tab** — if any reel failed, click **Retry & Run** to retry them immediately.
6. **Ask AI (RAG) tab** — click **Rebuild Index**, then ask questions across all your saved notes.
7. **Publish to your own website (optional)** — clone [official Quartz](https://github.com/jackyzha0/quartz), click **Apply Notezz UI** (or **Download UI Pack (.zip)**), then click **Run Update & Deploy**.

---

## Publishing Notezz (one-time Cloudflare setup, doable later from UI also)

```powershell
npx wrangler login
npx wrangler pages secret put NOTEZZ_PASSWORD --project-name notezz
npx wrangler pages secret put GEMINI_API_KEYS --project-name notezz
# optional live web search:
npx wrangler pages secret put TAVILY_API_KEY --project-name notezz
```

After that, updating your live site is a single click on **Run Update & Deploy** in the dashboard.

---

For architecture, file map, CLI commands, and troubleshooting, see **[DETAILS.md](./DETAILS.md)**.
