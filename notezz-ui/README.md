# Notezz UI Pack (for Quartz + Cloudflare Pages)

Drop-in Liquid Glass UI, password-only login, and hybrid Gemini RAG (+ optional Tavily web search) for your own [Quartz](https://github.com/jackyzha0/quartz) site. No Quartz source files are redistributed here.

## Install

1. Copy the `functions/` folder from this pack into the root of your Quartz folder.
2. In Cloudflare Pages (or via `npx wrangler pages secret put`):
   - `NOTEZZ_PASSWORD` — password for unlocking your site (required)
   - `GEMINI_API_KEYS` — comma-separated Gemini API key(s) for Ask AI (required for RAG)
   - `TAVILY_API_KEY` — optional key for the **Web search** toggle
3. Build Quartz, copy `rag_index.json` into `public/static/rag_index.json`, and deploy:
   ```powershell
   npx quartz build
   Copy-Item "path\to\rag_index.json" "public\static\rag_index.json" -Force
   npx wrangler pages deploy public --project-name YOUR_PROJECT --branch main --commit-dirty=true
   ```

Or click **Apply Notezz UI** in the `rbsv1` dashboard (`http://localhost:8420` → **Settings → Extension & Notezz Deploy**) to install this automatically.
