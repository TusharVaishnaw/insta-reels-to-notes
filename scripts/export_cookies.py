"""Export Instagram cookies from a running Chrome (started with --remote-debugging-port).
Usage:
  python scripts/export_cookies.py [port]              # writes cookies.txt (default port 9226)
  python scripts/export_cookies.py [port] --secondary  # writes cookies_downloader.txt (safe burner account)
  python scripts/export_cookies.py [port] --out FILE   # writes to custom path
Needs: pip install websocket-client
"""
import json
import sys
import time
import urllib.request
from pathlib import Path

_SRC = str(Path(__file__).resolve().parent.parent / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from config import COOKIES, DOWNLOAD_COOKIES


def to_netscape(cookies: list) -> str:
    lines = ["# Netscape HTTP Cookie File"]
    session_exp = int(time.time()) + 30 * 86400
    for c in cookies:
        if "instagram.com" not in c["domain"]:
            continue
        exp = int(c["expires"]) if c.get("expires", -1) > 0 else session_exp
        prefix = "#HttpOnly_" if c.get("httpOnly") else ""
        sub = "TRUE" if c["domain"].startswith(".") else "FALSE"
        lines.append("\t".join([
            prefix + c["domain"], sub, c.get("path", "/"),
            "TRUE" if c.get("secure") else "FALSE", str(exp), c["name"], c["value"]]))
    return "\n".join(lines) + "\n"


def fetch_cookies(port: str) -> list:
    import websocket
    ws_url = json.load(urllib.request.urlopen(f"http://localhost:{port}/json/version"))["webSocketDebuggerUrl"]
    ws = websocket.create_connection(ws_url, timeout=15)
    ws.send(json.dumps({"id": 1, "method": "Storage.getCookies"}))
    while True:
        msg = json.loads(ws.recv())
        if msg.get("id") == 1:
            ws.close()
            return msg["result"]["cookies"]


if __name__ == "__main__":
    args = sys.argv[1:]
    out = COOKIES
    port = "9226"
    if "--secondary" in args:
        out = DOWNLOAD_COOKIES
        args.remove("--secondary")
    if "--out" in args:
        idx = args.index("--out")
        out = Path(args[idx + 1])
        del args[idx:idx + 2]
    if args:
        port = args[0]
    cookies = fetch_cookies(port)
    if not any(c["name"] == "sessionid" and "instagram.com" in c["domain"] for c in cookies):
        sys.exit("No Instagram sessionid found. Log into instagram.com in that Chrome first.")
    out.write_text(to_netscape(cookies), encoding="utf-8")
    label = "secondary downloader" if out == DOWNLOAD_COOKIES else "primary"
    print(f"wrote {out} ({label})")
