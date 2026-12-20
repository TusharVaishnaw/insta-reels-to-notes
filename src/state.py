"""SQLite state, thread-safe.
status: pending -> captured -> extracted -> consolidated | failed
"""
import hashlib
import re
import sqlite3
import threading
import time

from config import DB, REELS

_local = threading.local()


def _c():
    c = getattr(_local, "c", None)
    if c is None:
        c = sqlite3.connect(DB, timeout=30, isolation_level=None)  # autocommit
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        _local.c = c
    return c


_c().execute("""CREATE TABLE IF NOT EXISTS reels (
    url TEXT PRIMARY KEY, id TEXT, collection TEXT,
    status TEXT, error TEXT, updated REAL)""")


def canonicalize(url: str) -> str:
    url = url.split("?")[0].rstrip("/")
    url = re.sub(r"instagram\.com/[^/]+/(reel|reels|p|tv)/", r"instagram.com/\1/", url)
    url = re.sub(r"instagram\.com/(reel|reels|tv)/", "instagram.com/p/", url)
    return url


def reel_id(url: str) -> str:
    return hashlib.sha1(canonicalize(url).encode()).hexdigest()[:12]


def _disk_status(rid: str) -> str:
    """Resume from files already on disk."""
    d = REELS / rid
    if (d / "extracted.json").exists():
        return "extracted"
    if (d / "video.mp4").exists():
        return "captured"
    img_dir = d / "images"
    if img_dir.is_dir() and any(img_dir.glob("img*.jpg")):
        return "captured"
    return "pending"


def add(url: str, collection: str = "uncategorized") -> bool:
    """Insert if new. True if inserted."""
    url = canonicalize(url)
    rid = reel_id(url)
    cur = _c().execute(
        "INSERT OR IGNORE INTO reels VALUES (?,?,?,?,NULL,?)",
        (url, rid, collection, _disk_status(rid), time.time()))
    return cur.rowcount == 1


def set_status(url: str, status: str, error=None):
    _c().execute("UPDATE reels SET status=?, error=?, updated=? WHERE url=?",
                 (status, error, time.time(), canonicalize(url)))


def fail(url: str, err):
    set_status(url, "failed", str(err)[-500:])


def by_status(*statuses):
    q = ",".join("?" * len(statuses))
    rows = _c().execute(
        f"SELECT * FROM reels WHERE status IN ({q}) ORDER BY rowid", statuses).fetchall()
    return [dict(r) for r in rows]


def all_reels():
    return [dict(r) for r in _c().execute("SELECT * FROM reels ORDER BY rowid")]


def counts() -> dict:
    return {r["status"]: r["n"] for r in
            _c().execute("SELECT status, COUNT(*) n FROM reels GROUP BY status")}


def retry_failed() -> int:
    rows = by_status("failed")
    for r in rows:
        set_status(r["url"], _disk_status(r["id"]))
    return len(rows)


def dismiss_failed(url: str | None = None) -> int:
    """Mark one failed reel (or all failed reels) as 'ignored' so it won't clutter
    the Failed list or get re-queued by extension delta-sync."""
    if url:
        cur = _c().execute(
            "UPDATE reels SET status='ignored', error=NULL, updated=? WHERE url=? AND status='failed'",
            (time.time(), canonicalize(url)))
        return cur.rowcount
    cur = _c().execute(
        "UPDATE reels SET status='ignored', error=NULL, updated=? WHERE status='failed'",
        (time.time(),))
    return cur.rowcount


def clear():
    _c().execute("DELETE FROM reels")
