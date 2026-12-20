"""python scripts/tools.py status | failed | retry | keys | reset --yes"""
import shutil
import sys
from pathlib import Path

_SRC = str(Path(__file__).resolve().parent.parent / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

import state
from config import REELS, KNOWLEDGE, NOTES


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "status":
        print(state.counts())
    elif cmd == "failed":
        rows = state.by_status("failed")
        for r in rows:
            print(f"{r['url']}\n  {r['error']}\n")
        print(f"total failed: {len(rows)}")
    elif cmd == "retry":
        print(f"{state.retry_failed()} failed reels reset. Press Start again with the same reels.json")
    elif cmd == "keys":
        import gemini
        for k in range(gemini.num_keys()):
            try:
                print(f"key {k}: {gemini.call('say ok', k).strip()}")
            except Exception as e:
                print(f"key {k}: FAILED {e}")
    elif cmd == "reset":
        if "--yes" not in sys.argv:
            print("wipes data/ and notes/ (cookies.txt and .env stay). Add --yes to confirm.")
            return
        state.clear()
        for d in (REELS, KNOWLEDGE, NOTES):
            shutil.rmtree(d, ignore_errors=True)
            d.mkdir(parents=True, exist_ok=True)
        print("reset done")
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
