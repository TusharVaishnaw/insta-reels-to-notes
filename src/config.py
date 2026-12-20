"""Paths + env. Everything lives in this one folder."""
import os
from pathlib import Path
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

DATA = ROOT / "data"
REELS = DATA / "reels"
KNOWLEDGE = DATA / "knowledge"
NOTES = ROOT / "notes"
DB = DATA / "state.db"
WEB_DIR = ROOT / "web"
DASHBOARD = WEB_DIR / "dashboard.html"
EXTENSION_DIR = ROOT / "extension"
NOTEZZ_UI = ROOT / "notezz-ui"
ENV_FILE = ROOT / ".env"
COOKIES = ROOT / "cookies.txt"                          # primary / fallback
DOWNLOAD_COOKIES = ROOT / "cookies_downloader.txt"      # secondary burner account (preferred for batch downloads)

_default_quartz = ROOT.parent / "quartz" / "quartz"
QUARTZ_DIR = Path(os.getenv("QUARTZ_DIR") or str(_default_quartz))
CF_PROJECT = os.getenv("CF_PROJECT", "notezz")
CF_BRANCH = os.getenv("CF_BRANCH", "main")
TAVILY_API_KEY = os.getenv("TAVILY_API_KEY", "")


def active_cookies() -> Path | None:
    """Return the cookies file to use for downloads (secondary account preferred)."""
    if DOWNLOAD_COOKIES.exists():
        return DOWNLOAD_COOKIES
    if COOKIES.exists():
        return COOKIES
    return None


def update_env(updates: dict[str, str]):
    """Safely update/append keys in .env without wiping unrelated entries."""
    lines = ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.exists() else []
    remaining = {k: str(v).strip() for k, v in updates.items() if v is not None}
    out = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            k = stripped.split("=", 1)[0].strip()
            if k in remaining:
                out.append(f"{k}={remaining.pop(k)}")
                continue
        out.append(line)
    for k, v in remaining.items():
        out.append(f"{k}={v}")
    ENV_FILE.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")

_keys = os.getenv("GEMINI_API_KEYS") or os.getenv("GEMINI_API_KEY", "")
KEYS = [k.strip() for k in _keys.split(",") if k.strip()]
MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
MIN_INTERVAL = float(os.getenv("GEMINI_MIN_INTERVAL", "4.5"))  # seconds between calls PER KEY
CHUNK = int(os.getenv("CONSOLIDATE_CHUNK", "10"))

for _d in (REELS, KNOWLEDGE, NOTES):
    _d.mkdir(parents=True, exist_ok=True)
