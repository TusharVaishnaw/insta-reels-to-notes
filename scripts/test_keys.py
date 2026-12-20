"""python scripts/test_keys.py  -> tests every key in GEMINI_API_KEYS (.env) in parallel."""
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

_SRC = str(Path(__file__).resolve().parent.parent / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from google import genai

from config import KEYS, MODEL


def test(i_key):
    i, key = i_key
    tag = f"key {i} (...{key[-4:]})"
    try:
        client = genai.Client(api_key=key)  # keep a reference, else it is GC-closed mid-call
        r = client.models.generate_content(model=MODEL, contents="reply with: ok")
        return tag, True, (r.text or "").strip()[:20]
    except Exception as e:
        msg = str(e)
        hint = ("invalid key" if "API_KEY_INVALID" in msg or "400" in msg[:20]
                else "quota/rate limit (429)" if "429" in msg or "RESOURCE_EXHAUSTED" in msg
                else "model not available for this key" if "404" in msg
                else msg[:120])
        return tag, False, hint


if __name__ == "__main__":
    if not KEYS:
        sys.exit("no keys found. Set GEMINI_API_KEYS=k1,k2 in .env")
    dupes = len(KEYS) - len(set(KEYS))
    if dupes:
        print(f"warning: {dupes} duplicate key(s) in .env, duplicates share one quota")
    print(f"model: {MODEL} | {len(KEYS)} key(s)\n")
    with ThreadPoolExecutor(len(KEYS)) as ex:
        results = list(ex.map(test, enumerate(KEYS)))
    for tag, ok, info in results:
        print(f"{'OK  ' if ok else 'FAIL'} {tag}: {info}")
    good = sum(ok for _, ok, _ in results)
    print(f"\n{good}/{len(KEYS)} working")
    sys.exit(0 if good == len(KEYS) else 1)
