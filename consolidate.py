"""Per-collection consolidation. Chunks run in parallel across keys, then a parallel pairwise fold.
Only collections that have newly extracted reels are redone.
If a Gemini merge fails, the unmerged items are kept (nothing is lost).
"""
import json
import re
from concurrent.futures import ThreadPoolExecutor

import gemini
import state
from config import REELS, KNOWLEDGE, CHUNK
from schema import CONSOLIDATE_PROMPT, FOLD_PROMPT, TOPIC_JSON


def load() -> dict:
    """{collection: [topic-shaped items]} for collections with new extractions."""
    todo = {r["collection"] for r in state.by_status("extracted")}
    buckets = {}
    for r in state.by_status("extracted", "consolidated"):
        if r["collection"] not in todo:
            continue
        p = REELS / r["id"] / "extracted.json"
        if not p.exists():
            continue
        d = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(d, list):
            d = d[0]
        buckets.setdefault(r["collection"], []).append({**d, "sources": [r["url"]]})
    return buckets


def _ask(tpl: str, items: list, key: int) -> list:
    prompt = tpl.format(items=json.dumps(items, ensure_ascii=False), schema=TOPIC_JSON)
    out = gemini.parse_json(gemini.call(prompt, key))
    return out if isinstance(out, list) else [out]


def _safe(tpl: str, items: list, key: int) -> list:
    try:
        return _ask(tpl, items, key)
    except Exception as e:
        print(f"[consolidate] merge failed ({e}); keeping unmerged")
        return items


def _pmap(fn, args: list, workers: int) -> list:
    with ThreadPoolExecutor(workers) as ex:
        return list(ex.map(fn, args))


def consolidate(items: list) -> list:
    keys = gemini.num_keys()
    workers = keys * 2
    chunks = [items[i:i + CHUNK] for i in range(0, len(items), CHUNK)]
    lists = _pmap(lambda a: _safe(CONSOLIDATE_PROMPT, a[1], a[0] % keys),
                  list(enumerate(chunks)), workers)
    while len(lists) > 1:
        pairs = [lists[i] + lists[i + 1] for i in range(0, len(lists) - 1, 2)]
        odd = [lists[-1]] if len(lists) % 2 else []
        lists = _pmap(lambda a: _safe(FOLD_PROMPT, a[1], a[0] % keys),
                      list(enumerate(pairs)), workers) + odd
    return lists[0]


def run(buckets: dict, on_tick=None):
    for coll, items in buckets.items():
        final = consolidate(items)
        name = re.sub(r"[^\w.-]+", "_", coll)
        (KNOWLEDGE / f"{name}.json").write_text(
            json.dumps(final, indent=2, ensure_ascii=False), encoding="utf-8")
        for it in items:
            state.set_status(it["sources"][0], "consolidated")
        print(f"[{coll}] {len(items)} reels -> {len(final)} topics")
        if on_tick:
            on_tick()
