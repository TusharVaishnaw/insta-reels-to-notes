"""data/knowledge/<collection>.json -> notes/<collection>/<category>.md (Obsidian)"""
import json
import re
import shutil
from collections import defaultdict

import state
from config import KNOWLEDGE, NOTES, REELS

MAX_SOURCES_WITH_IMAGES = 2  # 2 frames each
IMAGE_WIDTH = 340  # px; fits 2 side-by-side in Obsidian's default line width


def slug(s) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(s).lower()).strip("-") or "uncategorized"


def link(x) -> str:
    x = str(x).strip()
    return x if "://" in x else "[[" + re.sub(r"[\[\]#|^\\/:]", "", x) + "]]"


def _list(v) -> list:
    return [v] if isinstance(v, str) else list(v or [])


def _img_num(p) -> int:
    m = re.search(r"_?(\d+)$", p.stem)
    return int(m.group(1)) if m else 0


def frames(t: dict, ids: dict, assets) -> list:
    out = []
    for url in _list(t.get("sources"))[:MAX_SOURCES_WITH_IMAGES]:
        rid = ids.get(state.canonicalize(url))
        if not rid:
            continue
        img_dir = REELS / rid / "images"
        if img_dir.is_dir():
            imgs = sorted(img_dir.glob("img*.jpg"), key=_img_num)
            if imgs:
                for i, src in enumerate(imgs, 1):
                    name = f"{rid}_{i}.jpg"
                    shutil.copy(src, assets / name)
                    out.append(f"![[{name}|{IMAGE_WIDTH}]]")
                continue
        found_video_frame = False
        for i in (1, 2):
            name = f"{rid}_{i}.jpg"
            src = REELS / rid / "frames" / f"frame{i}.jpg"
            dst = assets / name
            if src.exists():
                shutil.copy(src, dst)
                out.append(f"![[{name}|{IMAGE_WIDTH}]]")
                found_video_frame = True
        if not found_video_frame:
            existing = sorted(assets.glob(f"{rid}_*.jpg"), key=_img_num)
            for dst in existing:
                out.append(f"![[{dst.name}|{IMAGE_WIDTH}]]")
    return out


def render(t: dict, ids: dict, assets) -> str:
    L = [f"## {t.get('topic') or 'Untitled'}", ""]
    if t.get("summary"):
        L += [str(t["summary"]), ""]
    if t.get("actionable_takeaway"):
        L += [f"**Takeaway:** {t['actionable_takeaway']}", ""]
    imgs = frames(t, ids, assets)
    if imgs:
        L += ["".join(imgs[i:i + 2]) for i in range(0, len(imgs), 2)] + [""]
    for title, key, fmt in (("Tools", "tools_mentioned", link),
                            ("Method", "steps_or_method", str),
                            ("Key claims", "key_claims", str),
                            ("Resources", "resources_links", link)):
        v = _list(t.get(key))
        if v:
            L += [f"**{title}**", *[f"- {fmt(x)}" for x in v], ""]
    tags = _list(t.get("tags"))
    if tags:
        L += ["Tags: " + " ".join("#" + re.sub(r"[^\w-]+", "-", str(g).strip()) for g in tags), ""]
    src = _list(t.get("sources"))
    if src:
        L += ["**Sources**", *[f"- {u}" for u in src], ""]
    return "\n".join(L)


_URL_RE = re.compile(r"https?://[^\s)>]+")


def _section_urls(section: str) -> set[str]:
    return {state.canonicalize(u) for u in _URL_RE.findall(section) if "instagram.com" in u}


def _split_existing_sections(text: str) -> tuple[str, list[str]]:
    """Return (header_line, [topic_sections]) from an existing category .md file."""
    parts = re.split(r"(?=^##\s+)", text, flags=re.M)
    header = parts[0].strip() if parts else ""
    sections = []
    for p in parts[1:]:
        cleaned = re.sub(r"\n?---\s*$", "", p.strip()).strip()
        if cleaned:
            sections.append(cleaned + "\n")
    return header, sections


def _merge_write(md_path, heading: str, new_items: list[dict], ids: dict, assets):
    """Merge newly rendered topic sections into md_path by Instagram source URL.
    Preserves older topic sections whose sources aren't in new_items.
    """
    new_sections = [render(t, ids, assets) for t in new_items]
    new_urls = set()
    for t in new_items:
        for u in _list(t.get("sources")):
            new_urls.add(state.canonicalize(u))

    if md_path.exists():
        header, existing_sections = _split_existing_sections(md_path.read_text(encoding="utf-8"))
        kept = []
        for sec in existing_sections:
            sec_urls = _section_urls(sec)
            if not sec_urls or sec_urls.isdisjoint(new_urls):
                kept.append(sec)
        all_sections = kept + new_sections
        top = header or f"# {heading}"
    else:
        all_sections = new_sections
        top = f"# {heading}"

    body = "\n---\n\n".join(all_sections)
    md_path.write_text(f"{top}\n\n{body}\n", encoding="utf-8")


def run():
    ids = {r["url"]: r["id"] for r in state.all_reels()}
    for kf in sorted(KNOWLEDGE.glob("*.json")):
        topics = json.loads(kf.read_text(encoding="utf-8"))
        if not topics:
            continue
        cdir = NOTES / kf.stem
        assets = cdir / "assets"
        assets.mkdir(parents=True, exist_ok=True)
        by_cat = defaultdict(list)
        for t in topics:
            by_cat[slug(t.get("category"))].append(t)
        for cat, items in by_cat.items():
            heading = items[0].get("category") or "uncategorized"
            _merge_write(cdir / f"{cat}.md", heading, items, ids, assets)
        print(f"[{kf.stem}] merged {len(by_cat)} files")
