"""Gemini: key pool + per-key throttle + retry + file upload. Any number of keys."""
import json
import re
import threading
import time

from google import genai
from google.genai import errors

import config
from config import MODEL, MIN_INTERVAL

_clients: list = []
_locks: list = []
_next: list = []
_loaded_keys: list = []


def _sync_keys():
    global _clients, _locks, _next, _loaded_keys
    if config.KEYS != _loaded_keys:
        _loaded_keys = list(config.KEYS)
        _clients = [genai.Client(api_key=k) for k in _loaded_keys]
        _locks = [threading.Lock() for _ in _loaded_keys]
        _next = [0.0] * len(_loaded_keys)
    if not _loaded_keys:
        raise RuntimeError("No Gemini keys configured. Add them in the Setup tab or .env (GEMINI_API_KEYS=k1,k2).")


def num_keys() -> int:
    _sync_keys()
    return len(_loaded_keys)


def _client(key: int):
    _sync_keys()
    return _clients[key % len(_loaded_keys)]


def _throttle(key: int):
    _sync_keys()
    key %= len(_loaded_keys)
    with _locks[key]:
        slot = max(time.time(), _next[key])
        wait = slot - time.time()
        if wait > 0:
            time.sleep(wait)
        _next[key] = slot + MIN_INTERVAL


def _retry(fn, key: int, retries: int = 5):
    for a in range(retries):
        try:
            return fn()
        except Exception as e:
            code = getattr(e, "code", None)
            net = any(x in str(e) for x in ("SSL", "Connect", "Timeout", "timed out", "Read"))
            retryable = (isinstance(e, errors.APIError) and code in (429, 500, 503, 504)) or net
            if not retryable or a == retries - 1:
                raise
            wait = min(60, 5 * 2 ** a)
            print(f"[gemini key{key}] {code or 'net'} error, retry in {wait}s")
            time.sleep(wait)


def call(contents, key: int, model: str = MODEL) -> str:
    """generate_content -> text. Throttled per key, retried."""
    def go():
        _throttle(key)
        return _client(key).models.generate_content(model=model, contents=contents)
    resp = _retry(go, key)
    if resp.text is None:
        raise RuntimeError("Gemini returned no text (blocked/filtered?)")
    return resp.text


def upload(path, key: int):
    c = _client(key)
    f = _retry(lambda: c.files.upload(file=str(path)), key)
    while f.state.name == "PROCESSING":
        time.sleep(2)
        f = c.files.get(name=f.name)
    if f.state.name != "ACTIVE":
        raise RuntimeError(f"gemini file state {f.state.name}")
    return f


def delete(f, key: int):
    try:
        _client(key).files.delete(name=f.name)
    except Exception:
        pass


def parse_json(text: str):
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
    return json.loads(text)
