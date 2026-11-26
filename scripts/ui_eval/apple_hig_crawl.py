#!/usr/bin/env python3
"""Polite crawl of Apple's Human Interface Guidelines images, for private evaluation and annotation research (operator approved 2026-11-25).

    python3 -m scripts.ui_eval.apple_hig_crawl --out DIR [--max-pages 400] [--delay 1.0] [--macos-only]

Apple's content is "Copyright Apple Inc. All rights reserved" (every page's own `legalNotices`), so this tool NEVER republishes pixels: it stores them locally for our
own detector evaluation and writes an index (url, page, platforms, alt text, sha256) from which a release manifest lists WHERE an image comes from, not the image.

Behaviour: reads the site's robots.txt first and fetches only what it allows; identifies itself; one request per `--delay` seconds (default 1.0); backs off and stops after
repeated errors; stays on developer.apple.com over HTTPS; caps every download at 20 MiB; reads the page data (JSON) that backs each HIG page and follows only
`/design/human-interface-guidelines/` links, breadth first, up to `--max-pages`. Images are the light and dark 2x variants; the alt text is kept (a free weak label).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.robotparser import RobotFileParser

HOST = "https://developer.apple.com"
PREFIX = "/design/human-interface-guidelines"
DATA = "/tutorials/data"
IMAGE_BASE = "/tutorials"  # the page data says /images/com.apple.HIG/x@2x.png; the site serves it at /tutorials/images/... (the bare /images/ path is a 404, measured 2026-11-25)
USER_AGENT = "ui-dataset-research/0.1 (private evaluation crawler; respects robots.txt)"
MAX_IMAGE_BYTES = 20 * 1024 * 1024
COPYRIGHT = "Apple Inc. All rights reserved. Not redistributable; fetch from the url."


def supports_macos(page: dict[str, Any]) -> bool:
    platforms = ((page.get("metadata") or {}).get("customMetadata") or {}).get("supported-platforms", "")
    return "macos" in [p.strip() for p in platforms.split(",")]


def _platforms(page: dict[str, Any]) -> list[str]:
    raw = ((page.get("metadata") or {}).get("customMetadata") or {}).get("supported-platforms", "")
    return [p.strip() for p in raw.split(",") if p.strip()]


def extract_images(page: dict[str, Any], page_path: str) -> list[dict[str, Any]]:
    out = []
    for key, ref in (page.get("references") or {}).items():
        if ref.get("type") != "image":
            continue
        for variant in ref.get("variants", []):
            traits = variant.get("traits", [])
            out.append({
                "id": key, "url": HOST + IMAGE_BASE + variant["url"], "theme": "dark" if "dark" in traits else "light",
                "scale": next((t for t in traits if t.endswith("x")), "1x"), "alt": ref.get("alt", ""), "page": page_path, "platforms": _platforms(page),
            })
    return out


def child_pages(page: dict[str, Any]) -> list[str]:
    return [ref["url"] for ref in (page.get("references") or {}).values() if ref.get("type") == "topic" and str(ref.get("url", "")).startswith(PREFIX)]


def robots_checker(robots_txt: str) -> Callable[[str], bool]:
    parser = RobotFileParser()
    parser.parse(robots_txt.splitlines())
    return lambda url: parser.can_fetch(USER_AGENT, url)


def fetch_bytes(url: str) -> bytes:
    if not url.startswith(HOST + "/"):
        raise ValueError(f"refusing to fetch outside {HOST}: {url[:80]}")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310 - host and https enforced above
        data = response.read(MAX_IMAGE_BYTES + 1)
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("download exceeds the size cap")
    return data


def fetch_page(path: str) -> dict[str, Any]:
    return json.loads(fetch_bytes(f"{HOST}{DATA}{path}.json"))


def crawl(fetch: Callable[[str], dict[str, Any]], start: list[str], max_pages: int, delay: float, sleep: Callable[[float], None] = time.sleep,
          allow: Callable[[str], bool] = lambda url: True, max_consecutive_errors: int = 3) -> dict[str, Any]:
    queue, seen = deque(start), set(start)
    pages: list[str] = []
    images: list[dict[str, Any]] = []
    errors: list[tuple[str, str]] = []
    streak = 0
    while queue and len(pages) < max_pages:
        path = queue.popleft()
        if not allow(HOST + path):
            continue
        if pages or errors:
            sleep(delay)
        try:
            page = fetch(path)
        except (OSError, ValueError) as exc:
            errors.append((path, str(exc)))
            streak += 1
            if streak >= max_consecutive_errors:
                break
            sleep(delay * 2)
            continue
        streak = 0
        pages.append(path)
        images += extract_images(page, path)
        for child in child_pages(page):
            if child not in seen:
                seen.add(child)
                queue.append(child)
    return {"pages": pages, "images": images, "errors": errors}


def download(images: list[dict[str, Any]], out_dir: Path, fetch: Callable[[str], bytes] = fetch_bytes, delay: float = 1.0, sleep: Callable[[float], None] = time.sleep,
             errors: list[tuple[str, str]] | None = None) -> list[dict[str, Any]]:
    """A failed download is appended to `errors` (url, reason), never swallowed: a whole run storing nothing must say why."""
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    for image in images:
        name = hashlib.sha256(image["url"].encode()).hexdigest()[:16] + ".png"
        target = out_dir / name
        if target.is_file():
            data = target.read_bytes()
        else:
            sleep(delay)
            try:
                data = fetch(image["url"])
            except (OSError, ValueError) as exc:
                if errors is not None:
                    errors.append((image["url"], str(exc)))
                continue
            target.write_bytes(data)
        rows.append({**image, "file": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
    return rows


def render_index(rows: list[dict[str, Any]]) -> str:
    return "".join(json.dumps({**row, "copyright": COPYRIGHT}) + "\n" for row in rows)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-pages", type=int, default=400)
    parser.add_argument("--delay", type=float, default=1.0)
    parser.add_argument("--macos-only", action="store_true")
    args = parser.parse_args(argv)
    if args.delay < 0.5:
        print("apple_hig_crawl: delay below 0.5 s is refused", file=sys.stderr)
        return 2
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    try:
        allow = robots_checker(fetch_bytes(f"{HOST}/robots.txt").decode("utf-8", "replace"))
    except (OSError, ValueError) as exc:
        print(f"apple_hig_crawl: cannot read robots.txt, not crawling: {exc}", file=sys.stderr)
        return 2
    result = crawl(fetch_page, [PREFIX], args.max_pages, args.delay, allow=allow)
    images = [i for i in result["images"] if i["scale"] == "2x" and (not args.macos_only or "macos" in i["platforms"])]
    download_errors: list[tuple[str, str]] = []
    rows = download(images, out / "images", delay=args.delay, errors=download_errors)
    (out / "index.jsonl").write_text(render_index(rows))
    print(json.dumps({"pages": len(result["pages"]), "page_errors": len(result["errors"]), "page_error_sample": result["errors"][:3], "images_listed": len(images),
                      "images_stored": len(rows), "download_errors": len(download_errors), "download_error_sample": download_errors[:3]}))
    return 0 if rows else 1


if __name__ == "__main__":
    sys.exit(main())
