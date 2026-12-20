"""Capture via yt-dlp. Sequential + paced (parallel = IG wall faster).
Output per reel: data/reels/<id>/{video.mp4, metadata.json, frames/frame1.jpg, frame2.jpg}
"""
import json
import random
import re
import shutil
import subprocess
import sys
import time
from functools import lru_cache

import yt_dlp
from PIL import Image

import state
from config import REELS, active_cookies

NO_VIDEO = ("no video formats", "no video.mp4 produced")

WALL = ("login", "rate-limit", "rate limit", "429", "checkpoint", "challenge", "empty media response")
WALL_STREAK = 4      # consecutive wall-like failures before cooldown
COOLDOWN = 600       # seconds
MAX_COOLDOWNS = 2    # then abort run (remaining stay pending)


@lru_cache(maxsize=1)
def _ffmpeg() -> str:
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def download(url: str, rid: str) -> float:
    """Download video.mp4 + metadata.json. Returns duration (s)."""
    d = REELS / rid
    d.mkdir(parents=True, exist_ok=True)
    opts = {
        "format": "bv*+ba/b",
        "merge_output_format": "mp4",
        "outtmpl": str(d / "video.%(ext)s"),
        "ffmpeg_location": _ffmpeg(),
        "quiet": True, "no_warnings": True, "noprogress": True,
        "retries": 3,
    }
    ck = active_cookies()
    if ck:
        opts["cookiefile"] = str(ck)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    if not (d / "video.mp4").exists():
        raise RuntimeError("no video.mp4 produced (image/carousel post?)")
    (d / "metadata.json").write_text(json.dumps({
        "url": url,
        "caption": info.get("description") or info.get("title") or "",
        "uploader": info.get("uploader"),
        "duration": info.get("duration"),
    }, ensure_ascii=False), encoding="utf-8")
    return info.get("duration") or 10


def download_images(url: str, rid: str) -> int:
    """Fallback for photo/carousel posts via gallery-dl.
    Saves all slides as data/reels/<id>/images/img1.jpg, img2.jpg, ... and metadata.json.
    Returns number of images saved.
    """
    d = REELS / rid
    img_dir = d / "images"
    if img_dir.exists():
        shutil.rmtree(img_dir)
    img_dir.mkdir(parents=True, exist_ok=True)

    cmd = [
        sys.executable, "-m", "gallery_dl",
        "--write-metadata",
        "--no-mtime",
        "-D", str(img_dir),
        "-f", "slide_{num}.{extension}",
    ]
    ck = active_cookies()
    if ck:
        cmd += ["--cookies", str(ck)]
    cmd.append(url)

    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    def _num(p):
        m = re.search(r"(\d+)", p.stem)
        return int(m.group(1)) if m else 0

    meta_files = sorted(img_dir.glob("*.json"), key=_num)
    raw_media = sorted(
        (p for p in img_dir.iterdir()
         if p.is_file() and p.suffix.lower() not in (".json", ".part", ".tmp")),
        key=_num,
    )

    saved = 0
    for p in raw_media:
        ext = p.suffix.lower()
        if ext in (".jpg", ".jpeg", ".png", ".webp", ".heic", ".avif"):
            saved += 1
            out = img_dir / f"img{saved}.jpg"
            try:
                with Image.open(p) as im:
                    im.convert("RGB").save(out, "JPEG", quality=92)
                if p.resolve() != out.resolve():
                    p.unlink(missing_ok=True)
            except Exception:
                if ext in (".jpg", ".jpeg"):
                    shutil.move(str(p), str(out))
                else:
                    saved -= 1
                    p.unlink(missing_ok=True)
        elif ext in (".mp4", ".mov", ".webm"):
            # Mixed carousel containing a video slide: grab a representative frame
            saved += 1
            out = img_dir / f"img{saved}.jpg"
            subprocess.run(
                [_ffmpeg(), "-y", "-loglevel", "error", "-ss", "0.5",
                 "-i", str(p), "-frames:v", "1", "-q:v", "3", str(out)],
                stdin=subprocess.DEVNULL, check=False,
            )
            p.unlink(missing_ok=True)
            if not out.exists():
                saved -= 1

    caption = ""
    uploader = None
    if meta_files:
        try:
            info = json.loads(meta_files[0].read_text(encoding="utf-8"))
            caption = info.get("description") or info.get("title") or ""
            uploader = info.get("username") or info.get("fullname")
        except Exception:
            pass
    for mf in meta_files:
        mf.unlink(missing_ok=True)

    if saved == 0:
        err = (res.stderr or res.stdout or "").strip()[-300:]
        raise RuntimeError(f"no images downloaded via gallery-dl: {err}")

    (d / "metadata.json").write_text(json.dumps({
        "url": url,
        "caption": caption,
        "uploader": uploader,
        "media_type": "images",
        "image_count": saved,
    }, ensure_ascii=False), encoding="utf-8")
    return saved


def make_frames(rid: str, duration: float):
    d = REELS / rid
    fd = d / "frames"
    fd.mkdir(exist_ok=True)
    for i, frac in enumerate((0.15, 0.55), 1):
        subprocess.run(
            [_ffmpeg(), "-y", "-loglevel", "error", "-ss", f"{duration * frac:.2f}",
             "-i", str(d / "video.mp4"), "-frames:v", "1", "-q:v", "3",
             str(fd / f"frame{i}.jpg")],
            stdin=subprocess.DEVNULL, check=False)


def run(reels, on_result, out_q) -> bool:
    """reels: list of state rows. on_result(url, ok, secs, err). Captured reels go to out_q.
    Returns True if aborted by IG wall."""
    streak = cooldowns = 0
    for i, r in enumerate(reels):
        url, rid = r["url"], r["id"]
        t0 = time.time()
        try:
            try:
                dur = download(url, rid)
                make_frames(rid, dur)
            except Exception as ve:
                if any(k in str(ve).lower() for k in NO_VIDEO):
                    download_images(url, rid)
                else:
                    raise
            state.set_status(url, "captured")
            out_q.put(r)
            streak = 0
            on_result(url, True, time.time() - t0, None)
        except Exception as e:
            state.fail(url, e)
            on_result(url, False, time.time() - t0, str(e))
            streak = streak + 1 if any(k in str(e).lower() for k in WALL) else 0
            if streak >= WALL_STREAK:
                if cooldowns >= MAX_COOLDOWNS:
                    print("[capture] IG wall persists, aborting. Re-run later.")
                    return True
                print(f"[capture] wall suspected, cooling down {COOLDOWN}s")
                time.sleep(COOLDOWN)
                cooldowns += 1
                streak = 0
        if i < len(reels) - 1:
            time.sleep(random.uniform(3, 6))
    return False
