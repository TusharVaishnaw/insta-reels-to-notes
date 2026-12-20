# rbsv1 — Instagram Saves → Obsidian Notes + AI Search + Website

Turn your saved Instagram **reels, photos, and carousels** into organized Markdown notes with screenshots, an **AI Q&A assistant (RAG)**, and an optional password-protected website (**Quartz + Cloudflare Pages**).

> Want to know how everything works under the hood, every API/file, and troubleshooting tips? Read **[docs/DETAILS.md](./docs/DETAILS.md)**.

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

## Viewing Notes Locally (Obsidian)

1. Download **Obsidian** (free): **https://obsidian.md/download**
2. Click **Open folder as vault** → select this repo's `notes/` folder.
3. Done — folders, links, tags, and side-by-side screenshots work out of the box.

> and Quartz if optional, its just for web version so you can view notes from any device remotely
---

## Project Structure

```text
pipeline.py      # Single entrypoint (starts dashboard at localhost:8420)
src/             # Core backend modules (capture, extract, consolidate, notes, rag)
web/             # Local dashboard frontend (dashboard.html)
extension/       # Unpacked Chrome extension (also downloadable as .zip from UI)
scripts/         # Optional CLI helpers (tools.py, export_cookies.py, test_keys.py)
notezz-ui/       # Drop-in Quartz UI + Auth + RAG pack (no Quartz source bundled)
docs/            # Technical guide (DETAILS.md)
```

---

For architecture, file map, CLI commands, and troubleshooting, see **[docs/DETAILS.md](./docs/DETAILS.md)**.
