"""Extract via Gemini. Workers pull reels from a queue (fed by capture).
None in the queue = no more work. Threads per key = 2 (overlaps upload with throttled calls).
"""
import json
import re
import threading
import time

from google.genai import types

import gemini
import state
from config import REELS
from schema import EXTRACT_PROMPT, SCHEMA_JSON

PER_KEY = 2


def extract_one(rid: str, key: int):
    d = REELS / rid
    out = d / "extracted.json"
    if out.exists():
        return
    caption = ""
    mp = d / "metadata.json"
    if mp.exists():
        m = json.loads(mp.read_text(encoding="utf-8"))
        caption = str(m.get("caption") or m.get("description") or "")
    prompt = EXTRACT_PROMPT.format(schema=SCHEMA_JSON, caption=caption)
    video_path = d / "video.mp4"
    img_dir = d / "images"
    if video_path.exists():
        f = gemini.upload(video_path, key)
        try:
            data = gemini.parse_json(gemini.call([f, prompt], key))
        finally:
            gemini.delete(f, key)
    elif img_dir.is_dir():
        imgs = sorted(
            img_dir.glob("img*.jpg"),
            key=lambda p: int(re.search(r"(\d+)", p.stem).group(1)),
        )
        if not imgs:
            raise RuntimeError("no video.mp4 or images found for extraction")
        parts = [types.Part.from_bytes(data=p.read_bytes(), mime_type="image/jpeg") for p in imgs]
        img_note = f"\n\nNote: This is an Instagram photo/carousel post with {len(imgs)} image(s) shown in order."
        data = gemini.parse_json(gemini.call([*parts, prompt + img_note], key))
    else:
        raise RuntimeError("no video.mp4 or images found for extraction")
    if isinstance(data, list):
        data = data[0]
    out.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def _worker(key, q, on_result):
    while True:
        r = q.get()
        if r is None:
            q.put(None)  # wake the other workers
            return
        t0 = time.time()
        try:
            extract_one(r["id"], key)
            state.set_status(r["url"], "extracted")
            on_result(r["url"], True, time.time() - t0, None)
        except Exception as e:
            state.fail(r["url"], e)
            on_result(r["url"], False, time.time() - t0, str(e))


def run(q, on_result):
    """Blocks until q yields None and all workers finish."""
    threads = []
    for key in range(gemini.num_keys()):
        for _ in range(PER_KEY):
            t = threading.Thread(target=_worker, args=(key, q, on_result), daemon=True)
            t.start()
            threads.append(t)
    for t in threads:
        t.join()
