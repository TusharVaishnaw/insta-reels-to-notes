"""Single entrypoint.
  python pipeline.py              -> dashboard at http://localhost:8420
  python pipeline.py reels.json   -> headless
Capture and extract run at the same time (queue). Consolidate + notes run after.
"""
import copy
import io
import json
import math
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

_SRC = str(Path(__file__).resolve().parent / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

import capture
import config
import consolidate
import extract
import gemini
import notes
import rag
import state
from config import (
    CHUNK, COOKIES, DASHBOARD, DATA, DOWNLOAD_COOKIES, EXTENSION_DIR, MIN_INTERVAL,
    NOTES, NOTEZZ_UI, ROOT, active_cookies, update_env,
)

_rag_state = {"running": False, "last_error": None, "last_built": None}
_sync_state = {"running": False, "ok": None, "logs": [], "step": "", "url": None}
_sync_lock = threading.Lock()


def _sync_log(msg: str):
    with _sync_lock:
        _sync_state["logs"].append(msg)
        if len(_sync_state["logs"]) > 200:
            _sync_state["logs"] = _sync_state["logs"][-200:]


def _zip_folder(folder: Path) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(folder.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(folder))
    return buf.getvalue()


def _run_pending(total_hint: int = 0):
    """Run capture -> extract -> consolidate -> notes for all pending/captured reels.
    Caller must have _claim()ed.
    """
    global _busy
    try:
        pend = state.by_status("pending")
        have = state.by_status("captured")
        P.set_total_reels(len(pend) + len(have) or total_hint)
        P.stage("capture", "running" if pend else "done", total=len(pend), done=0)
        P.stage("extract", "running" if (pend or have) else "done", total=len(pend) + len(have), done=0)

        q = queue.Queue()
        for r in have:
            q.put(r)
        ext = threading.Thread(target=extract.run, args=(q, _report("extract")), daemon=True)
        ext.start()
        if pend:
            capture.run(pend, _report("capture"), q)
            c = P.get("capture")
            P.add_total("extract", -(c["total"] - c["done"] - c["failed"]))
            P.stage("capture", "done")
        q.put(None)
        ext.join()
        P.stage("extract", "done")

        buckets = consolidate.load()
        P.stage("consolidate", "running", total=len(buckets), done=0)
        consolidate.run(buckets, lambda: P.tick("consolidate"))
        P.stage("consolidate", "done")

        P.stage("markdown", "running", total=1, done=0)
        notes.run()
        P.tick("markdown")
        P.stage("markdown", "done")

        c = state.counts()
        bits = []
        if c.get("failed"):
            bits.append(f"{c['failed']} failed (open Failed tab)")
        if c.get("pending"):
            bits.append(f"{c['pending']} still pending (IG wall? re-run later)")
        P.finish("done", note="; ".join(bits) or None)
    except Exception as e:
        traceback.print_exc()
        P.finish("error", error=str(e))
    finally:
        with _lock:
            _busy = False


def _run_sync_deploy(deploy: bool, rebuild_rag: bool):
    with _sync_lock:
        _sync_state.update(running=True, ok=None, logs=[], step="starting", url=None)
    try:
        if rebuild_rag:
            _sync_state["step"] = "rag"
            _sync_log("1/4 Rebuilding RAG index (Gemini embeddings)...")
            rag.build()
            _sync_log(f"    Saved {rag.INDEX_PATH.name} ({rag.INDEX_PATH.stat().st_size / (1024*1024):.2f} MB)")

        qdir = config.QUARTZ_DIR
        if not qdir.exists():
            raise RuntimeError(f"Quartz folder not found: {qdir} (set QUARTZ_DIR in Setup tab)")

        _sync_state["step"] = "sync"
        _sync_log(f"2/4 Syncing notes/ -> {qdir / 'content'} (preserving index.md)...")
        dst_content = qdir / "content"
        dst_content.mkdir(parents=True, exist_ok=True)
        copied = 0
        for p in NOTES.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(NOTES)
            if rel.parts[0].startswith(".") or str(rel).lower() == "index.md":
                continue
            target = dst_content / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists() or target.stat().st_size != p.stat().st_size or target.stat().st_mtime < p.stat().st_mtime:
                shutil.copy2(p, target)
                copied += 1
        _sync_log(f"    Synced {copied} new/updated file(s).")

        _sync_state["step"] = "build"
        _sync_log("3/4 Building Quartz (npx quartz build)...")
        npx = "npx.cmd" if sys.platform == "win32" else "npx"
        b = subprocess.run([npx, "quartz", "build"], cwd=str(qdir), capture_output=True, text=True, check=False)
        for line in (b.stdout or "").splitlines()[-6:]:
            if line.strip():
                _sync_log("    " + line.strip())
        if b.returncode != 0:
            raise RuntimeError(f"Quartz build failed: {(b.stderr or b.stdout)[-300:]}")

        if rag.INDEX_PATH.exists():
            dst_idx = qdir / "public" / "static" / "rag_index.json"
            dst_idx.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(rag.INDEX_PATH, dst_idx)
            _sync_log("    Copied rag_index.json into public/static/")

        if deploy:
            _sync_state["step"] = "deploy"
            proj = config.CF_PROJECT or "notezz"
            branch = config.CF_BRANCH or "main"
            _sync_log(f"4/4 Deploying to Cloudflare Pages ({proj})...")
            d = subprocess.run(
                [npx, "--yes", "wrangler", "pages", "deploy", "public",
                 "--project-name", proj, "--branch", branch, "--commit-dirty=true"],
                cwd=str(qdir), capture_output=True, text=True, check=False,
            )
            out = (d.stdout or "") + "\n" + (d.stderr or "")
            m = re.search(r"https://[a-z0-9-]+\." + re.escape(proj) + r"\.pages\.dev", out)
            if m:
                _sync_state["url"] = f"https://{proj}.pages.dev"
                _sync_log(f"    Deployed! {m.group(0)}")
            if d.returncode != 0:
                hint = " (Tip: run 'npx wrangler login' once in your terminal if not signed in.)" if "login" in out.lower() or "auth" in out.lower() else ""
                raise RuntimeError(f"Wrangler deploy failed: {out[-300:]}{hint}")
        else:
            _sync_log("4/4 Skipped Cloudflare deploy (build only).")

        _sync_state["step"] = "done"
        _sync_state["ok"] = True
        _sync_log("✓ Done!")
    except Exception as e:
        _sync_state["ok"] = False
        _sync_state["step"] = "error"
        _sync_log(f"✗ Error: {e}")
    finally:
        _sync_state["running"] = False

PORT = 8420
UPLOAD = DATA / "uploaded_reels.json"
NAMES = ("ingest", "capture", "extract", "consolidate", "markdown")
CONSOLIDATE_CALL_SECS = 20  # typical latency of one big consolidate/fold call (estimate)


class Progress:
    """In-memory, thread-safe. Served as-is at /status."""

    def __init__(self):
        self.lock = threading.Lock()
        self.log = {}

    def reset(self, total):
        with self.lock:
            self.log = {
                "status": "running", "started_at": time.time(), "total_reels": total,
                "error": None, "note": None,
                "stages": {n: {"done": 0, "failed": 0, "total": 0, "status": "pending", "t0": None, "ema": None}
                           for n in NAMES}}

    def stage(self, name, status, total=None, done=None):
        with self.lock:
            s = self.log["stages"][name]
            s["status"] = status
            if status == "running" and s["t0"] is None:
                s["t0"] = time.time()
            if total is not None:
                s["total"] = total
            if done is not None:
                s["done"] = done

    def tick(self, name, ok=True, secs=None):
        with self.lock:
            s = self.log["stages"][name]
            s["done" if ok else "failed"] += 1
            if ok and secs is not None:  # smoothed per-item service time
                s["ema"] = secs if s.get("ema") is None else 0.8 * s["ema"] + 0.2 * secs

    def add_total(self, name, delta):
        with self.lock:
            self.log["stages"][name]["total"] += delta

    def set_total_reels(self, n):
        with self.lock:
            self.log["total_reels"] = n

    def get(self, name):
        with self.lock:
            return dict(self.log["stages"][name])

    def finish(self, status, error=None, note=None):
        with self.lock:
            self.log.update(status=status, error=error, note=note, finished_at=time.time())

    def snapshot(self):
        with self.lock:
            if not self.log:
                return {}
            log = copy.deepcopy(self.log)
        now = time.time()
        log["elapsed_seconds"] = round(log.get("finished_at", now) - log["started_at"])
        running = [n for n, s in log["stages"].items() if s["status"] == "running"]
        log["stage"] = "+".join(running) or "finishing"
        log["eta_seconds"] = self._eta(log, now) if log["status"] == "running" else 0
        for s in log["stages"].values():
            s.pop("t0", None)
            s.pop("ema", None)
        return log

    @staticmethod
    def _eta(log, now):
        """End-to-end seconds left: capture || extract (overlapped) + consolidate + notes."""
        st = log["stages"]
        cap, ext, con, md = st["capture"], st["extract"], st["consolidate"], st["markdown"]
        if st["ingest"]["status"] != "done":
            return None
        keys = gemini.num_keys()
        workers = keys * extract.PER_KEY

        cap_left = 0 if cap["status"] == "done" else max(0, cap["total"] - cap["done"] - cap["failed"])
        ext_left = 0 if ext["status"] == "done" else max(0, ext["total"] - ext["done"] - ext["failed"])

        t_cap = 0.0
        if cap_left:
            n = cap["done"] + cap["failed"]
            if n == 0:
                return None  # no sample yet
            t_cap = cap_left * (now - cap["t0"]) / n  # wall rate, includes pacing sleeps

        t_ext = 0.0
        if ext_left:
            svc = ext.get("ema")
            if svc:
                rate = min(workers / svc, keys / MIN_INTERVAL)  # reels/s the Gemini side can do
                t_ext = ext_left / rate
                if cap_left:  # extract can't finish before the last reel is captured
                    t_ext = max(t_ext, t_cap + svc)
            elif cap_left:
                t_ext = t_cap + 30
            else:
                return None

        t_con = 0.0
        if con["status"] != "done":
            chunks = max(1, math.ceil(max(1, ext["total"]) / CHUNK))
            calls = chunks + chunks - 1
            rounds = 1 + (math.ceil(math.log2(chunks)) if chunks > 1 else 0)
            t_con = rounds * (CONSOLIDATE_CALL_SECS + MIN_INTERVAL) + calls * MIN_INTERVAL / keys
            if con["status"] == "running":
                t_con = max(5.0, t_con - (now - con["t0"]))
        t_md = 0.0 if md["status"] == "done" else 5.0
        return round(max(t_cap, t_ext) + t_con + t_md)


P = Progress()
_lock = threading.Lock()
_busy = False


def _claim() -> bool:
    global _busy
    with _lock:
        if _busy:
            return False
        _busy = True
        return True


def _report(stage):
    def cb(url, ok, secs, err):
        P.tick(stage, ok, secs)
        if not ok:
            print(f"FAILED [{stage}] {url}: {str(err)[-200:]}")
            if stage == "capture":
                P.add_total("extract", -1)  # this reel will never reach extract
    return cb


def run_pipeline(path: str):
    """Caller must have _claim()ed."""
    global _busy
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        reels = data.get("reels", [])
        m = re.search(r"/saved/([^/]+)/", data.get("source", "") or "")
        collection = m.group(1) if m else "uncategorized"
        P.reset(len(reels))

        P.stage("ingest", "running")
        added = sum(state.add(r["url"], collection) for r in reels if r.get("url"))
        P.stage("ingest", "done", total=added, done=added)

        pend = state.by_status("pending")
        have = state.by_status("captured")
        P.set_total_reels(len(pend) + len(have))
        P.stage("capture", "running" if pend else "done", total=len(pend), done=0)
        P.stage("extract", "running" if (pend or have) else "done", total=len(pend) + len(have), done=0)

        q = queue.Queue()
        for r in have:
            q.put(r)
        ext = threading.Thread(target=extract.run, args=(q, _report("extract")), daemon=True)
        ext.start()
        if pend:
            capture.run(pend, _report("capture"), q)
            c = P.get("capture")  # reels never attempted (IG wall abort) won't reach extract
            P.add_total("extract", -(c["total"] - c["done"] - c["failed"]))
            P.stage("capture", "done")
        q.put(None)
        ext.join()
        P.stage("extract", "done")

        buckets = consolidate.load()
        P.stage("consolidate", "running", total=len(buckets), done=0)
        consolidate.run(buckets, lambda: P.tick("consolidate"))
        P.stage("consolidate", "done")

        P.stage("markdown", "running", total=1, done=0)
        notes.run()
        P.tick("markdown")
        P.stage("markdown", "done")

        c = state.counts()
        bits = []
        if c.get("failed"):
            bits.append(f"{c['failed']} failed (python scripts/tools.py failed / retry)")
        if c.get("pending"):
            bits.append(f"{c['pending']} still pending (IG wall? re-run later)")
        P.finish("done", note="; ".join(bits) or None)
    except Exception as e:
        traceback.print_exc()
        P.finish("error", error=str(e))
    finally:
        with _lock:
            _busy = False


ALLOWED_ORIGINS = {"https://www.instagram.com", f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _cors(self):
        """Only the Instagram page (extension HUD) and our own dashboard may call us."""
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        path, _, qs = self.path.partition("?")
        if path in ("/", "/dashboard.html"):
            body = DASHBOARD.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/status":
            self._json(P.snapshot())
        elif path == "/latest":  # extension delta-sync: URLs already known for this collection
            coll = parse_qs(qs).get("collection", [None])[0]
            self._json({"urls": [r["url"] for r in state.all_reels()
                                 if coll is None or r["collection"] == coll]})
        elif path == "/meta":
            ck = active_cookies()
            mode = "secondary" if ck == DOWNLOAD_COOKIES else ("primary" if ck == COOKIES else "none")
            counts = state.counts()
            idx = rag.INDEX_PATH
            rag_meta = {"exists": idx.exists(), "running": _rag_state["running"],
                        "last_error": _rag_state["last_error"], "count": 0, "size_mb": 0.0}
            if idx.exists():
                try:
                    raw = json.loads(idx.read_text(encoding="utf-8"))
                    rag_meta["count"] = raw.get("count", len(raw.get("chunks", [])))
                    rag_meta["size_mb"] = round(idx.stat().st_size / (1024 * 1024), 2)
                except Exception:
                    pass
            self._json({
                "counts": counts,
                "failed_count": counts.get("failed", 0),
                "busy": _busy,
                "cookies": {
                    "mode": mode,
                    "file": ck.name if ck else None,
                    "has_secondary": DOWNLOAD_COOKIES.exists(),
                    "has_primary": COOKIES.exists(),
                },
                "rag": rag_meta,
            })
        elif path == "/failed":
            rows = state.by_status("failed")
            ansi = re.compile(r"\x1b\[[0-9;]*m")
            self._json({"items": [
                {"url": r["url"], "collection": r["collection"],
                 "error": ansi.sub("", r["error"] or "").strip()}
                for r in rows
            ]})
        elif path == "/extension.zip":
            if not EXTENSION_DIR.is_dir():
                self._json({"error": "extension/ folder missing"}, 404)
                return
            data = _zip_folder(EXTENSION_DIR)
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", 'attachment; filename="rbsv1-extension.zip"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == "/notezz-ui.zip":
            if not NOTEZZ_UI.is_dir():
                self._json({"error": "notezz-ui/ folder missing"}, 404)
                return
            data = _zip_folder(NOTEZZ_UI)
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", 'attachment; filename="notezz-ui-pack.zip"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == "/sync/status":
            with _sync_lock:
                self._json(copy.deepcopy(_sync_state))
        elif path == "/settings":
            self._json({
                "gemini_key_count": len(config.KEYS),
                "gemini_model": config.MODEL,
                "tavily_set": bool(config.TAVILY_API_KEY),
                "quartz_dir": str(config.QUARTZ_DIR),
                "quartz_exists": config.QUARTZ_DIR.is_dir(),
                "cf_project": config.CF_PROJECT,
                "cf_branch": config.CF_BRANCH,
            })
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        global _busy
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else b"{}"

        if self.path == "/cookies/secondary":
            try:
                data = json.loads(body.decode("utf-8"))
                text = str(data.get("cookies") or "")
            except Exception:
                self._json({"error": "invalid json"}, 400)
                return
            if "sessionid" not in text or "instagram.com" not in text:
                self._json({"error": "Invalid cookies file (must be Netscape format containing instagram.com sessionid)."}, 400)
                return
            DOWNLOAD_COOKIES.write_text(text, encoding="utf-8")
            self._json({"ok": True, "file": DOWNLOAD_COOKIES.name, "mode": "secondary"})
            return

        if self.path == "/failed/dismiss":
            try:
                data = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                data = {}
            if data.get("all"):
                n = state.dismiss_failed(None)
            else:
                u = str(data.get("url") or "").strip()
                if not u:
                    self._json({"error": "url or all:true required"}, 400)
                    return
                n = state.dismiss_failed(u)
            self._json({"ok": True, "dismissed": n})
            return

        if self.path == "/failed/retry":
            try:
                data = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                data = {}
            n = state.retry_failed()
            started = False
            if data.get("run") and n > 0:
                if _claim():
                    P.reset(n)
                    P.stage("ingest", "done", total=n, done=n)
                    threading.Thread(target=_run_pending, args=(n,), daemon=True).start()
                    started = True
            self._json({"ok": True, "reset": n, "started": started})
            return

        if self.path == "/quartz/apply-ui":
            qdir = config.QUARTZ_DIR
            if not qdir.is_dir():
                self._json({"error": f"Quartz folder not found: {qdir}. Set QUARTZ_DIR in Setup tab."}, 400)
                return
            if not NOTEZZ_UI.is_dir():
                self._json({"error": "notezz-ui/ pack not found"}, 404)
                return
            dst_fn = qdir / "functions"
            (dst_fn / "api").mkdir(parents=True, exist_ok=True)
            shutil.copy2(NOTEZZ_UI / "functions" / "_middleware.js", dst_fn / "_middleware.js")
            shutil.copy2(NOTEZZ_UI / "functions" / "api" / "rag.js", dst_fn / "api" / "rag.js")
            cfg = qdir / "quartz.config.default.yaml"
            if cfg.exists():
                txt = cfg.read_text(encoding="utf-8")
                if "pageTitle: Quartz 5" in txt:
                    cfg.write_text(txt.replace("pageTitle: Quartz 5", "pageTitle: Notezz", 1), encoding="utf-8")
            self._json({"ok": True, "target": str(dst_fn)})
            return

        if self.path == "/cf/secrets":
            try:
                data = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                self._json({"error": "invalid json"}, 400)
                return
            pw = str(data.get("notezz_password") or "").strip()
            proj = (str(data.get("cf_project") or "").strip() or config.CF_PROJECT or "notezz")
            qdir = config.QUARTZ_DIR if config.QUARTZ_DIR.is_dir() else ROOT
            npx = "npx.cmd" if sys.platform == "win32" else "npx"
            to_put = {}
            if pw:
                to_put["NOTEZZ_PASSWORD"] = pw
            if config.KEYS:
                to_put["GEMINI_API_KEYS"] = ",".join(config.KEYS)
            if config.TAVILY_API_KEY:
                to_put["TAVILY_API_KEY"] = config.TAVILY_API_KEY
            if not to_put:
                self._json({"error": "Nothing to push (enter a site password or configure API keys first)."}, 400)
                return
            pushed, failed = [], []
            for k, v in to_put.items():
                p = subprocess.run(
                    [npx, "--yes", "wrangler", "pages", "secret", "put", k, "--project-name", proj],
                    cwd=str(qdir), input=v, text=True, capture_output=True, check=False,
                )
                if p.returncode == 0:
                    pushed.append(k)
                else:
                    failed.append(f"{k}: {(p.stderr or p.stdout or '')[-140:].strip()}")
            if failed:
                self._json({"error": "; ".join(failed), "pushed": pushed}, 502)
                return
            self._json({"ok": True, "pushed": pushed, "project": proj})
            return

        if self.path == "/sync/deploy":
            if _sync_state["running"]:
                self._json({"error": "Sync/deploy already running"}, 409)
                return
            try:
                data = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                data = {}
            deploy = bool(data.get("deploy", True))
            rebuild_rag = bool(data.get("rebuild_rag", True))
            threading.Thread(target=_run_sync_deploy, args=(deploy, rebuild_rag), daemon=True).start()
            self._json({"ok": True})
            return

        if self.path == "/settings":
            try:
                data = json.loads(body.decode("utf-8"))
            except Exception:
                self._json({"error": "invalid json"}, 400)
                return
            env_updates = {}
            if "gemini_api_keys" in data and str(data["gemini_api_keys"]).strip():
                keys_raw = str(data["gemini_api_keys"]).strip()
                env_updates["GEMINI_API_KEYS"] = keys_raw
                config.KEYS = [k.strip() for k in keys_raw.split(",") if k.strip()]
            if "gemini_model" in data and str(data["gemini_model"]).strip():
                env_updates["GEMINI_MODEL"] = str(data["gemini_model"]).strip()
                config.MODEL = env_updates["GEMINI_MODEL"]
            if "tavily_api_key" in data and str(data["tavily_api_key"]).strip():
                env_updates["TAVILY_API_KEY"] = str(data["tavily_api_key"]).strip()
                config.TAVILY_API_KEY = env_updates["TAVILY_API_KEY"]
            if "quartz_dir" in data and str(data["quartz_dir"]).strip():
                env_updates["QUARTZ_DIR"] = str(data["quartz_dir"]).strip()
                config.QUARTZ_DIR = Path(env_updates["QUARTZ_DIR"])
            if "cf_project" in data and str(data["cf_project"]).strip():
                env_updates["CF_PROJECT"] = str(data["cf_project"]).strip()
                config.CF_PROJECT = env_updates["CF_PROJECT"]
            if "cf_branch" in data and str(data["cf_branch"]).strip():
                env_updates["CF_BRANCH"] = str(data["cf_branch"]).strip()
                config.CF_BRANCH = env_updates["CF_BRANCH"]
            if env_updates:
                update_env(env_updates)
            self._json({"ok": True, "updated": list(env_updates.keys())})
            return

        if self.path == "/rag/rebuild":
            if _rag_state["running"]:
                self._json({"error": "RAG rebuild already running"}, 409)
                return
            def _run_rag():
                _rag_state["running"] = True
                _rag_state["last_error"] = None
                try:
                    rag.build()
                    _rag_state["last_built"] = time.time()
                except Exception as e:
                    _rag_state["last_error"] = str(e)
                finally:
                    _rag_state["running"] = False
            threading.Thread(target=_run_rag, daemon=True).start()
            self._json({"ok": True})
            return

        if self.path == "/api/rag":
            try:
                data = json.loads(body.decode("utf-8"))
                q = str(data.get("question") or "").strip()
                history = data.get("history") if isinstance(data.get("history"), list) else []
            except Exception:
                self._json({"error": "invalid json"}, 400)
                return
            if not q:
                self._json({"error": "Question is required"}, 400)
                return
            try:
                answer, hits = rag.ask(q, history=history)
                self._json({
                    "answer": answer,
                    "sources": [
                        {"title": c["title"], "collection": c["collection"], "file": c["file"],
                         "source": c.get("source", ""), "score": round(score, 3)}
                        for score, c in hits
                    ],
                })
            except Exception as e:
                self._json({"error": str(e)}, 500)
            return

        if self.path != "/start":
            self.send_response(404)
            self.end_headers()
            return
        try:
            data = json.loads(body.decode("utf-8"))
            urls = [r["url"] for r in data.get("reels", []) if r.get("url")]
        except Exception:
            self._json({"error": "invalid json"}, 400)
            return
        if not _claim():
            self._json({"error": "pipeline already running"}, 409)
            return
        cookies = data.pop("cookies", None)  # never persisted inside uploaded_reels.json
        if isinstance(cookies, str) and "sessionid" in cookies:
            if DOWNLOAD_COOKIES.exists():
                print("[pipeline] using secondary cookies_downloader.txt; ignoring extension main-account cookies")
            else:
                COOKIES.write_text(cookies, encoding="utf-8")
        known = {r["url"] for r in state.all_reels()}
        skipped = sum(1 for u in urls if state.canonicalize(u) in known)
        UPLOAD.write_text(json.dumps(data), encoding="utf-8")
        threading.Thread(target=run_pipeline, args=(str(UPLOAD),), daemon=True).start()
        ck = active_cookies()
        self._json({"ok": True, "inserted": len(urls) - skipped, "skipped": skipped,
                    "cookies": ck.name if ck else None,
                    "mode": "secondary" if ck == DOWNLOAD_COOKIES else ("primary" if ck == COOKIES else "none")})


def main():
    ck = active_cookies()
    if ck == DOWNLOAD_COOKIES:
        print(f"cookies: secondary downloader ({DOWNLOAD_COOKIES.name}) — main account protected")
    elif ck == COOKIES:
        print(f"WARNING: using primary cookies.txt for downloads. Add {DOWNLOAD_COOKIES.name} to use a secondary IG account.")
    else:
        print("note: no cookies.txt next to pipeline.py -> anonymous mode (IG may show login wall)")
    if len(sys.argv) == 2:
        _claim()
        run_pipeline(sys.argv[1])
        print(json.dumps(P.snapshot(), indent=2))
        return
    server = ThreadingHTTPServer(("localhost", PORT), Handler)
    url = f"http://localhost:{PORT}"
    print(f"Dashboard: {url}")
    threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")


if __name__ == "__main__":
    main()