# rbsv1 — Technical Details & Architecture

← Back to **[README.md](../README.md)**

This document explains how `rbsv1` works, how every module fits together, how to customize or run things from the CLI, and how the optional Quartz + Cloudflare Pages deployment (`Notezz`) is structured.

---

## 1. Architecture Overview

```text
Instagram Saved Collection
   │  (Chrome extension or reels.json)
   ▼
pipeline.py (http://localhost:8420 + web/dashboard.html)
   ├── src/capture.py     ── yt-dlp (videos → 2 frames) / gallery-dl fallback (photos & carousels → all slides)
   ├── src/extract.py     ── Gemini multimodal extraction (video file upload or ordered JPEG parts)
   ├── src/consolidate.py ── Parallel chunked Gemini merge per collection (data/knowledge/*.json)
   ├── src/notes.py       ── Non-destructive merge by Instagram URL into notes/<collection>/<category>.md
   └── src/rag.py         ── Gemini embeddings (gemini-embedding-001, 768 dims) → data/rag_index.json
                                │
                                ▼
                    Optional Web Publishing (Quartz)
                    • Official Quartz repo (not bundled here)
                    • Drop-in notezz-ui/ pack (functions/_middleware.js + functions/api/rag.js)
                    • Deployed via Wrangler to Cloudflare Pages
```

---

## 2. File Map

| File / Folder | Purpose |
|---|---|
| `pipeline.py` | Single entrypoint, HTTP server, dashboard API, background pipeline & deploy runner |
| `web/dashboard.html` | Full frontend control center (Run, Ask AI, Settings — Liquid Glass theme matching Notezz) |
| `src/config.py` | Paths (`ROOT` = repo root), `.env` loader/updater, `active_cookies()` secondary-account resolver |
| `src/state.py` | Thread-safe SQLite state tracker (`data/state.db`) with statuses `pending → captured → extracted → consolidated \| failed` |
| `src/capture.py` | Sequential paced downloader with IG login/rate-limit wall detection & `gallery-dl` photo/carousel fallback |
| `src/extract.py` | Multi-key Gemini worker pool; handles both `video.mp4` and multi-image `images/img*.jpg` posts |
| `src/consolidate.py` | Parallel chunked consolidation and pairwise fold across Gemini keys |
| `src/notes.py` | Merges topics into Obsidian Markdown by Instagram source URL, copies assets, renders images in rows of 2 (`\|340`) |
| `src/gemini.py` | Lazy-loading Gemini API key pool with per-key rate throttling and exponential backoff |
| `src/rag.py` | Chunks notes by `## ` heading, embeds with `gemini-embedding-001`, saves `data/rag_index.json`, CLI `build`/`search`/`ask` |
| `src/schema.py` | Single JSON schema & prompts shared across extract, consolidate, and fold |
| `scripts/export_cookies.py` | Exports Instagram cookies from Chrome DevTools port (`--secondary` writes `cookies_downloader.txt`) |
| `scripts/tools.py` | CLI helper for `status`, `failed`, `retry`, `keys`, `reset --yes` |
| `scripts/test_keys.py` | Tests every Gemini key in `.env` in parallel |
| `extension/` | Unpacked Chrome extension (served directly as `/extension.zip` from the dashboard) |
| `notezz-ui/` | Redistributable UI + Auth + RAG Cloudflare Pages Functions pack (no Quartz source redistributed) |
| `docs/DETAILS.md` | This document |

---

## 3. Video vs. Photo & Carousel Posts

1. `capture.py` tries **`yt-dlp`** first (`bv*+ba/b` → `video.mp4`) and extracts 2 frames at 15% and 55% duration.
2. If `yt-dlp` raises `No video formats found!` or produces no `video.mp4`, `capture.py` automatically falls back to **`gallery-dl`**:
   - Downloads all slides of the post into `data/reels/<id>/images/img1.jpg`, `img2.jpg`, ...
   - Converts `.webp` / `.png` / `.heic` / `.avif` to JPEG via Pillow.
   - Extracts a representative frame for any video slide inside a mixed carousel.
   - Saves caption and uploader to `metadata.json`.
3. `extract.py` detects `images/img*.jpg` when `video.mp4` is absent and sends all slides in order to Gemini as `image/jpeg` parts.
4. `notes.py` copies **all** slides to `notes/<collection>/assets/<id>_<i>.jpg` and embeds them in **rows of 2 columns** (`![[id_1.jpg|340]]![[id_2.jpg|340]]`).
5. When `data/reels/<id>/` is missing/cleaned up later, `notes.py` falls back to any `<id>_*.jpg` already inside `assets/` so existing embeds are never stripped.

---

## 4. Secondary Instagram Account (Anti-Ban)

Batch downloading with your primary Instagram session risks rate-limits or bans.

- `cookies_downloader.txt` (secondary account) always takes priority over `cookies.txt` (primary account) via `config.active_cookies()`.
- When `cookies_downloader.txt` exists, cookies sent by the Chrome extension to `/start` are **ignored** so your main account never overwrites the downloader account.
- Upload `cookies_downloader.txt` in the dashboard's **Settings → 2nd Instagram Account** section, or run:
  ```powershell
  python scripts/export_cookies.py 9226 --secondary
  ```

---

## 5. Non-Destructive Note Merging

`notes.py` merges new topics into existing `<collection>/<category>.md` files **by canonical Instagram source URL**:
- Existing topic sections whose source URLs are not in the new batch are **preserved**.
- Matching source URLs are refreshed with the latest consolidated output.
- Re-running `notes.run()` never wipes older recovered/appended topics.

---

## 6. RAG & Optional Web Search

- **Embedding model:** `gemini-embedding-001` (`output_dimensionality=768`, L2-normalized floats rounded to 5 decimals — ~2.8 MB for 370 chunks).
- **Generation model:** `gemini-3.5-flash-lite` (configurable via `GEMINI_MODEL`).
- **Local dashboard & CLI:** `POST /api/rag` and `python src/rag.py ask "..."`.
- **Cloudflare Pages (`notezz-ui/functions/api/rag.js`):**
  - Caches `/static/rag_index.json` in Worker isolate memory.
  - Uses **hybrid retrieval** (cosine similarity + keyword boost on titles/content, top-8 chunks).
  - Supports an optional **Web search (Tavily)** toggle (`TAVILY_API_KEY`, 1,000 free searches/mo). Note: Gemini's built-in Google Search grounding has `0` quota on the free tier.

---

## 7. Quartz Integration & License Compliance

Quartz is **not** copied or redistributed in this repository. To publish your notes:

1. Clone the official repo: https://github.com/jackyzha0/quartz
2. Click **Apply Notezz UI** in `http://localhost:8420` → **Settings → Extension & Notezz Deploy** (or download `/notezz-ui.zip` and copy `functions/` into your Quartz root).
3. What `notezz-ui/functions/` provides:
   - `_middleware.js`: password-only auth (`NOTEZZ_PASSWORD`, HMAC-SHA256 signed `HttpOnly; Secure; SameSite=Lax` cookie, 30-day TTL, CSRF check), account menu popover protecting `Log out`, Liquid Glass floating **Ask AI** drawer (`Esc` & click-outside close), Toggle Squash switch, rendered Markdown with `[1]`/`[W1]` citation pills, dark-mode View Transition wipe, text decode micro-interactions, copy checkmark draw, number odometer, toast stack, compact card-based folder pages with horizontal tag pills, and click-folder-name-to-collapse.
   - `api/rag.js`: authenticated `POST /api/rag` endpoint with hybrid search + optional Tavily grounding.
4. Clicking **Run Update & Deploy** runs:
   1. `rag.build()` → `data/rag_index.json`
   2. Copies `notes/` → `<QUARTZ_DIR>/content/` (skips `.obsidian`, preserves `index.md`)
   3. `npx quartz build`
   4. Copies `data/rag_index.json` → `<QUARTZ_DIR>/public/static/rag_index.json`
   5. Optionally runs `npx wrangler pages deploy public --project-name <CF_PROJECT> --branch <CF_BRANCH> --commit-dirty=true`

---

## 8. Environment Variables (`.env`)

See `.env.example`:

| Variable | Required | Default | Description |
|---|---|---|---|
| `GEMINI_API_KEYS` | Yes | — | Comma-separated Gemini API keys (rotates & throttles per key) |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Model used for extraction, consolidation, and RAG answers |
| `GEMINI_MIN_INTERVAL` | No | `4.5` | Seconds between calls per key |
| `CONSOLIDATE_CHUNK` | No | `10` | Items per consolidation call |
| `TAVILY_API_KEY` | No | — | Enables live web search toggle in Notezz Ask AI |
| `QUARTZ_DIR` | No | `../quartz/quartz` | Local path to your Quartz repository |
| `CF_PROJECT` | No | `notezz` | Cloudflare Pages project name |
| `CF_BRANCH` | No | `main` | Cloudflare Pages deployment branch |

---

## 9. Dashboard API Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Serves `web/dashboard.html` |
| `GET` | `/status`, `/meta`, `/latest` | Pipeline progress, account/DB/RAG metadata, extension delta-sync |
| `GET` | `/failed` | Lists failed reels from `state.db` |
| `POST` | `/start` | Starts pipeline with uploaded `reels.json` |
| `POST` | `/failed/retry` | Resets failed reels; `{ "run": true }` immediately retries them |
| `POST` | `/cookies/secondary` | Saves uploaded Netscape cookies to `cookies_downloader.txt` |
| `POST` | `/rag/rebuild` | Rebuilds `data/rag_index.json` in background |
| `POST` | `/api/rag` | Queries local RAG index with Gemini |
| `GET` | `/extension.zip` | Live ZIP download of `extension/` |
| `GET` | `/notezz-ui.zip` | Live ZIP download of `notezz-ui/` |
| `POST` | `/quartz/apply-ui` | Installs `notezz-ui/functions/` into `QUARTZ_DIR` |
| `POST` | `/cf/secrets` | Pushes `NOTEZZ_PASSWORD` + configured API keys to Cloudflare Pages |
| `POST` / `GET` | `/sync/deploy`, `/sync/status` | One-click RAG rebuild + sync + Quartz build + optional CF deploy |
| `GET` / `POST` | `/settings` | Masked `.env` status and live config update |

---

## 10. Troubleshooting & CLI Reference

```powershell
python pipeline.py                    # start web UI at http://localhost:8420
python pipeline.py reels.json         # headless mode
python scripts/tools.py status        # DB counts by status
python scripts/tools.py failed        # inspect failed URLs and error messages
python scripts/tools.py retry         # reset failed reels
python scripts/tools.py keys          # test all Gemini keys
python scripts/test_keys.py           # parallel key check
python scripts/export_cookies.py 9226 --secondary
python src/rag.py build               # rebuild RAG index
python src/rag.py search "query"      # semantic search only (no LLM call)
python src/rag.py ask "question"      # RAG answer with inline citations
```

- **Deleted a note locally but it still shows on Quartz?** Delete the matching `.md` file from `<QUARTZ_DIR>/content/` before clicking **Run Update & Deploy**.
- **Cloudflare site still shows old version?** Open your main domain (`https://<project>.pages.dev`), not a frozen deployment hash URL, and hard-refresh (`Ctrl+Shift+R`).
- **Before pushing to GitHub:** `.gitignore` already excludes `.env`, `cookies*.txt`, `*.pem`, `*.crx`, `data/`, `notes/`, and `__pycache__/`. Never force-add secrets.
