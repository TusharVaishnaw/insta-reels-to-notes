# rbsv1 — Instagram Saves → Obsidian Notes + AI Search + Website

Turn your saved Instagram **reels, photos, and carousels** into organized Markdown notes with screenshots, an **AI Q&A assistant (RAG)**, and an optional password-protected website (**Quartz + Cloudflare Pages**).

> Want to know how everything works under the hood, every API/file, and troubleshooting tips? Read **[DETAILS.md](./DETAILS.md)**.

---

## Features

- **Videos, photos & carousels** — extracts full notes from reels and downloads every slide of photo/carousel posts.
- **Obsidian-ready Markdown** — clean notes grouped by folder/category with side-by-side screenshots.
- **Secondary IG account support** — use a backup account for batch downloads to protect your main account.
- **Never loses old notes** — merges new posts cleanly instead of overwriting existing files.
- **Ask AI (RAG)** — chat with all your saved notes using free Gemini keys, with clickable source links.
- **Optional live web search** — combine your notes with Tavily web results when a post leaves out details.
- **One-click web dashboard** — upload, retry failed posts, download the extension, push Cloudflare secrets, and deploy from your browser.
- **Private Notezz website** — optional password-only Quartz site with Liquid Glass UI and built-in Ask AI drawer.

---

## Quick Start

You only ever need to run **one** command — everything else happens in your browser.

```powershell
git clone https://github.com/TusharVaishnaw/insta-reels-to-notes.git
cd insta-reels-to-notes
pip install -r requirements.txt
python pipeline.py
```

Your browser opens automatically at **http://localhost:8420**.

---

## Getting a Free Gemini API Key

1. Open **https://aistudio.google.com/apikey** and sign in with your Google account.
2. Click **Create API key** (choose a new or existing Google Cloud project).
3. Copy the key (`AIza...`) and paste it into **Settings → API Keys & Paths** (or `GEMINI_API_KEYS=` in `.env`).

> **Tip:** Add multiple free keys separated by commas (`key1,key2,key3`) for faster parallel processing.

---

## Using the Dashboard

- **Run** — upload your `reels.json` (or push from the extension) and click **Start**. Any failed reels appear here with a one-click **Retry & Run** button.
- **Ask AI** — click **Rebuild Index**, then ask questions across all your saved notes.
- **Settings** —
  - **2nd Instagram Account:** upload `cookies_downloader.txt` from a secondary account for safe downloads.
  - **Extension & Notezz Deploy:** download the Chrome extension (`.zip`), apply the Notezz UI pack to your [Quartz](https://github.com/jackyzha0/quartz) folder, push Cloudflare secrets (`NOTEZZ_PASSWORD` + API keys), and run **Update & Deploy** in one click.
  - **API Keys & Paths:** manage your Gemini keys, optional Tavily key, Quartz path, and Cloudflare project name.

---

For architecture, file map, CLI commands, and troubleshooting, see **[DETAILS.md](./DETAILS.md)**.
