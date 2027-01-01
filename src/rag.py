"""Gemini RAG over notes/<collection>/*.md (chunked by topic section).

Usage:
  python src/rag.py build                 # embed all notes -> data/rag_index.json
  python src/rag.py search "your query"   # top-k matching notes (no LLM call)
  python src/rag.py ask "your question"   # semantic search + Gemini answer with sources
"""
import json
import math
import re
import sys
import time
from pathlib import Path

from google.genai import types

import gemini
from config import DATA, MODEL, NOTES

EMBED_MODEL = "gemini-embedding-001"
EMBED_DIM = 768
BATCH_SIZE = 20
TOP_K = 6
INDEX_PATH = DATA / "rag_index.json"

HEADING_RE = re.compile(r"^##\s+(.+)$")
URL_RE = re.compile(r"https?://[^\s)>]+")
EMBED_IMG_RE = re.compile(r"!\[\[[^\]]+\]\]\s*")
WIKILINK_RE = re.compile(r"\[\[([^\]]+)\]\]")


def _normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(x * x for x in vec)) or 1.0
    return [round(x / norm, 5) for x in vec]


def _cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def _clean_text(raw: str) -> str:
    txt = EMBED_IMG_RE.sub("", raw)
    txt = WIKILINK_RE.sub(r"\1", txt)
    txt = re.sub(r"\n{3,}", "\n\n", txt)
    return txt.strip()


def _heading_slug(title: str) -> str:
    s = re.sub(r"[^a-z0-9\s-]", "", title.lower()).strip()
    return re.sub(r"[\s-]+", "-", s)


def load_chunks() -> list[dict]:
    """Split every notes/<collection>/*.md file into one chunk per '## ' topic section."""
    chunks: list[dict] = []
    for cdir in sorted(p for p in NOTES.iterdir() if p.is_dir() and not p.name.startswith(".")):
        coll = cdir.name
        for md in sorted(cdir.glob("*.md")):
            raw = md.read_text(encoding="utf-8")
            lines = raw.splitlines()
            # Quartz treats <folder>/<folder>.md as the folder index page (/<folder>/)
            base_path = f"/{coll}/" if md.stem.lower() == coll.lower() else f"/{coll}/{md.stem}"
            cur_title = None
            cur_lines: list[str] = []

            def flush():
                if not cur_title:
                    return
                body = "\n".join(cur_lines).strip()
                if not body:
                    return
                urls = URL_RE.findall(body)
                ig_url = next((u for u in urls if "instagram.com" in u), urls[0] if urls else "")
                cleaned = _clean_text(f"{cur_title}\n\n{body}")
                if len(cleaned) > 3000:
                    cleaned = cleaned[:3000]
                anchor = _heading_slug(cur_title)
                path = f"{base_path}#{anchor}" if anchor else base_path
                chunks.append({
                    "id": len(chunks),
                    "title": cur_title.strip(),
                    "collection": coll,
                    "file": f"{coll}/{md.name}",
                    "path": path,
                    "source": ig_url,
                    "text": cleaned,
                })

            for line in lines:
                m = HEADING_RE.match(line)
                if m:
                    flush()
                    cur_title = m.group(1)
                    cur_lines = []
                elif cur_title is not None:
                    if line.strip() == "---":
                        continue
                    cur_lines.append(line)
            flush()
    return chunks


def embed_batch(texts: list[str], key: int, task_type: str = "RETRIEVAL_DOCUMENT") -> list[list[float]]:
    client = gemini._client(key)
    cfg = types.EmbedContentConfig(task_type=task_type, output_dimensionality=EMBED_DIM)
    def go():
        gemini._throttle(key)
        return client.models.embed_content(model=EMBED_MODEL, contents=texts, config=cfg)
    resp = gemini._retry(go, key)
    return [_normalize(e.values) for e in resp.embeddings]


def build():
    chunks = load_chunks()
    print(f"Loaded {len(chunks)} topic chunks from {NOTES}")
    if not chunks:
        print("No chunks found.")
        return

    keys = gemini.num_keys()
    t0 = time.time()
    for i in range(0, len(chunks), BATCH_SIZE):
        batch = chunks[i:i + BATCH_SIZE]
        key = (i // BATCH_SIZE) % keys
        vecs = embed_batch([c["text"] for c in batch], key, task_type="RETRIEVAL_DOCUMENT")
        for c, v in zip(batch, vecs):
            c["vec"] = v
        print(f"  embedded {min(i + BATCH_SIZE, len(chunks))}/{len(chunks)}")

    payload = {
        "model": EMBED_MODEL,
        "dim": EMBED_DIM,
        "gen_model": MODEL,
        "count": len(chunks),
        "chunks": chunks,
    }
    INDEX_PATH.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_mb = INDEX_PATH.stat().st_size / (1024 * 1024)
    print(f"Saved {INDEX_PATH} ({size_mb:.2f} MB) in {time.time() - t0:.1f}s")


def _load_index() -> dict:
    if not INDEX_PATH.exists():
        raise FileNotFoundError(f"{INDEX_PATH} not found. Run: python src/rag.py build")
    return json.loads(INDEX_PATH.read_text(encoding="utf-8"))


def search(query: str, k: int = TOP_K) -> list[tuple[float, dict]]:
    idx = _load_index()
    qvec = embed_batch([query], 0, task_type="RETRIEVAL_QUERY")[0]
    scored = [(_cosine(qvec, c["vec"]), c) for c in idx["chunks"]]
    scored.sort(key=lambda x: x[0], reverse=True)
    return scored[:k]


def _rewrite_query(query: str, hist: list[tuple[str, str]]) -> str:
    if not hist:
        return query
    try:
        rw_hist = "\n".join(f"{r}: {t[:600]}" for r, t in hist[-6:])
        prompt = (
            "Rewrite the user's latest message into ONE concise, standalone RAG search query (max 25 words).\n"
            "Resolve pronouns like 'these', 'them', 'it', 'that' using the conversation history (include the actual titles/topics mentioned).\n"
            "Return ONLY the search query text — no quotes, no explanation.\n\n"
            f"Conversation:\n{rw_hist}\n\nLatest message: {query}\n\nStandalone search query:"
        )
        rw = gemini.call(prompt, 0, model=MODEL).strip().strip('"\'')[:250]
        return rw or query
    except Exception:
        return query


def ask(query: str, k: int = TOP_K, history: list[dict] | None = None) -> tuple[str, list[tuple[float, dict]]]:
    hist = []
    for m in (history or [])[-10:]:
        role = "Assistant" if m.get("role") == "assistant" else "User"
        text = str(m.get("text") or "").strip()[:800]
        if text:
            hist.append((role, text))
    search_q = _rewrite_query(query, hist)
    hits = search(search_q, k)
    context = "\n\n---\n\n".join(
        f"[{i}] {c['title']} ({c['file']})\n{c['text']}"
        for i, (_, c) in enumerate(hits, 1)
    )
    hist_block = (
        "Conversation so far:\n" + "\n".join(f"{r}: {t}" for r, t in hist) + "\n\n"
        if hist else ""
    )
    prompt = (
        "You are a helpful assistant answering questions using ONLY the user's personal notes below.\n"
        "Use the conversation history to resolve follow-up references (e.g. 'the 2nd one', 'that', 'compare them').\n"
        "Cite matching notes inline as [1], [2], etc. If the notes don't cover the answer, say so clearly.\n\n"
        f"{hist_block}Notes:\n{context}\n\n"
        f"Question: {query}\n\n"
        "Answer concisely and specifically:"
    )
    answer = gemini.call(prompt, 0, model=MODEL).strip()
    return answer, hits


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    cmd = sys.argv[1].lower()
    if cmd == "build":
        build()
    elif cmd == "search":
        q = " ".join(sys.argv[2:]).strip()
        if not q:
            print('Usage: python src/rag.py search "your query"')
            return
        for score, c in search(q):
            print(f"{score:.3f}  [{c['collection']}] {c['title']}  ({c['file']})")
    elif cmd == "ask":
        q = " ".join(sys.argv[2:]).strip()
        if not q:
            print('Usage: python src/rag.py ask "your question"')
            return
        answer, hits = ask(q)
        print("\n" + answer + "\n")
        print("Sources:")
        for i, (score, c) in enumerate(hits, 1):
            src = f" — {c['source']}" if c.get("source") else ""
            print(f"  [{i}] ({score:.2f}) {c['title']} [{c['file']}]{src}")
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
