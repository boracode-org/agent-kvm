from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import apple_hig_crawl as c  # noqa: E402

ROOT = "/design/human-interface-guidelines"


def _page(path: str, children: list[str], images: dict[str, str], platforms: str = "macos,ios") -> dict:
    refs: dict = {}
    for child in children:
        refs[f"doc://x/{child}"] = {"type": "topic", "url": child}
    for name, alt in images.items():
        refs[name] = {"type": "image", "alt": alt, "variants": [
            {"url": f"/images/com.apple.HIG/{name[:-4]}@2x.png", "traits": ["2x", "light"]},
            {"url": f"/images/com.apple.HIG/{name[:-4]}~dark@2x.png", "traits": ["2x", "dark"]},
        ]}
    return {"identifier": {"url": f"doc://com.apple.HIG{path}"}, "metadata": {"customMetadata": {"supported-platforms": platforms}}, "references": refs}


def test_images_are_extracted_with_theme_scale_alt_page_and_platforms() -> None:
    page = _page(f"{ROOT}/buttons", [], {"alert.png": "An example alert."})
    images = c.extract_images(page, f"{ROOT}/buttons")
    assert {(i["theme"], i["scale"]) for i in images} == {("light", "2x"), ("dark", "2x")}
    assert all(i["url"].startswith("https://developer.apple.com/tutorials/images/") and i["alt"] == "An example alert." and i["page"] == f"{ROOT}/buttons" for i in images)
    assert images[0]["platforms"] == ["macos", "ios"]


def test_a_page_counts_as_macos_only_when_its_platform_list_says_so() -> None:
    assert c.supports_macos(_page("/p", [], {}, platforms="macos,ios"))
    assert not c.supports_macos(_page("/p", [], {}, platforms="ios,watchos"))
    assert not c.supports_macos({"metadata": {}}), "no platform list is not a yes"


def test_crawl_walks_child_pages_breadth_first_within_the_prefix_and_the_page_limit() -> None:
    pages = {
        ROOT: _page(ROOT, [f"{ROOT}/a", f"{ROOT}/b", "/documentation/other"], {}),
        f"{ROOT}/a": _page(f"{ROOT}/a", [f"{ROOT}/a1"], {"a.png": "A"}),
        f"{ROOT}/b": _page(f"{ROOT}/b", [], {"b.png": "B"}),
        f"{ROOT}/a1": _page(f"{ROOT}/a1", [], {"a1.png": "A1"}),
    }
    visited: list[str] = []

    def fetch(path: str) -> dict:
        visited.append(path)
        return pages[path]

    result = c.crawl(fetch, [ROOT], max_pages=10, delay=0.0, sleep=lambda s: None)
    assert visited == [ROOT, f"{ROOT}/a", f"{ROOT}/b", f"{ROOT}/a1"], "breadth first; the page outside the prefix is never fetched"
    assert {i["page"] for i in result["images"]} == {f"{ROOT}/a", f"{ROOT}/b", f"{ROOT}/a1"}
    limited = c.crawl(fetch, [ROOT], max_pages=2, delay=0.0, sleep=lambda s: None)
    assert len(limited["pages"]) == 2


def test_crawl_sleeps_between_requests_and_stops_after_repeated_failures() -> None:
    slept: list[float] = []
    pages = {ROOT: _page(ROOT, [f"{ROOT}/a", f"{ROOT}/b"], {})}

    def fetch(path: str) -> dict:
        if path in pages:
            return pages[path]
        raise OSError("503")

    result = c.crawl(fetch, [ROOT], max_pages=10, delay=1.5, sleep=slept.append, max_consecutive_errors=2)
    assert slept and all(s >= 1.5 for s in slept), "never faster than the stated delay"
    assert len(result["errors"]) == 2


def test_robots_rules_are_obeyed_and_a_disallowed_path_is_never_fetched() -> None:
    allowed = c.robots_checker("User-agent: *\nDisallow: /search/\nDisallow: /reference/\n")
    assert allowed("https://developer.apple.com/design/human-interface-guidelines/buttons")
    assert not allowed("https://developer.apple.com/search/x")
    fetched: list[str] = []

    def fetch(path: str) -> dict:
        fetched.append(path)
        return _page(path, ["/reference/secret"], {})

    c.crawl(fetch, [ROOT], max_pages=5, delay=0.0, sleep=lambda s: None, allow=lambda u: "/reference/" not in u)
    assert "/reference/secret" not in fetched


def test_download_hashes_each_image_skips_known_ones_and_caps_size(tmp_path: Path) -> None:
    images = [{"id": "a.png", "url": "https://developer.apple.com/images/a@2x.png", "theme": "light", "scale": "2x", "alt": "A", "page": "/p", "platforms": ["macos"]}]
    data = b"\x89PNG-bytes"
    rows = c.download(images, tmp_path, lambda url: data, delay=0.0, sleep=lambda s: None)
    assert rows[0]["sha256"] == hashlib.sha256(data).hexdigest() and rows[0]["bytes"] == len(data) and (tmp_path / rows[0]["file"]).read_bytes() == data
    calls: list[str] = []
    again = c.download(images, tmp_path, lambda url: calls.append(url) or data, delay=0.0, sleep=lambda s: None)
    assert calls == [] and again[0]["sha256"] == rows[0]["sha256"], "an image already on disk with the same hash is not fetched again"
    with pytest.raises(ValueError):
        c.fetch_bytes("http://developer.apple.com/x.png")
    with pytest.raises(ValueError):
        c.fetch_bytes("https://evil.example.com/x.png")


def test_a_failed_download_is_reported_with_its_reason_and_does_not_stop_the_rest(tmp_path: Path) -> None:
    images = [{"id": "a", "url": "https://developer.apple.com/tutorials/images/a.png", "theme": "light", "scale": "2x", "alt": "", "page": "/p", "platforms": ["macos"]},
              {"id": "b", "url": "https://developer.apple.com/tutorials/images/b.png", "theme": "light", "scale": "2x", "alt": "", "page": "/p", "platforms": ["macos"]}]

    def fetch(url: str) -> bytes:
        if url.endswith("a.png"):
            raise OSError("HTTP Error 404: Not Found")
        return b"\x89PNG-b"

    errors: list[tuple[str, str]] = []
    rows = c.download(images, tmp_path, fetch, delay=0.0, sleep=lambda s: None, errors=errors)
    assert [r["id"] for r in rows] == ["b"] and errors == [("https://developer.apple.com/tutorials/images/a.png", "HTTP Error 404: Not Found")]


def test_the_index_records_provenance_and_the_copyright_notice_never_a_licence() -> None:
    rows = [{"id": "a.png", "file": "x.png", "sha256": "0" * 64, "bytes": 1, "url": "https://developer.apple.com/images/a@2x.png", "page": "/p", "platforms": ["macos"], "alt": "A", "theme": "light", "scale": "2x"}]
    text = c.render_index(rows)
    first = json.loads(text.splitlines()[0])
    assert first["copyright"] == "Apple Inc. All rights reserved. Not redistributable; fetch from the url." and "license" not in first
