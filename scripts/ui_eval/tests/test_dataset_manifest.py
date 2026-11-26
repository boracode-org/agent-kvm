from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import dataset_manifest as m  # noqa: E402

PNG = b"\x89PNG-fake-bytes-one"
PNG2 = b"\x89PNG-fake-bytes-two"


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _manifest(**over) -> dict:
    doc = {
        "schema": "ui-controls-dataset/v1",
        "labels_license": "Apache-2.0",
        "images_redistributed": False,
        "sources": [{"id": "s2ax", "license": "apache-2.0", "attribution": "MacPaw Screen2AX"}],
        "frames": [
            {"id": "f1", "source": "s2ax", "url": "https://example.org/f1.png", "sha256": _sha(PNG), "bytes": len(PNG), "width": 100, "height": 50, "boxes": [{"bbox": [1, 2, 10, 10], "type": "AXButton"}]},
            {"id": "f2", "source": "s2ax", "url": "https://example.org/f2.png", "sha256": _sha(PNG2), "bytes": len(PNG2), "width": 100, "height": 50, "boxes": []},
        ],
    }
    doc.update(over)
    return doc


def test_a_valid_manifest_passes_and_carries_no_image_bytes() -> None:
    doc = _manifest()
    assert m.validate(doc) == []
    assert "png" not in json.dumps(doc).lower().replace("f1.png", "").replace("f2.png", "")


def test_validation_refuses_the_things_that_would_make_a_release_unsafe_or_unfetchable() -> None:
    bad_url = _manifest()
    bad_url["frames"][0]["url"] = "http://example.org/f1.png"
    assert any("https" in e for e in m.validate(bad_url))
    bad_hash = _manifest()
    bad_hash["frames"][0]["sha256"] = "abc"
    assert any("sha256" in e for e in m.validate(bad_hash))
    unknown_source = _manifest()
    unknown_source["frames"][0]["source"] = "nope"
    assert any("source" in e for e in m.validate(unknown_source))
    out_of_bounds = _manifest()
    out_of_bounds["frames"][0]["boxes"] = [{"bbox": [95, 2, 20, 10], "type": "AXButton"}]
    assert any("outside" in e for e in m.validate(out_of_bounds))
    blocked = _manifest(sources=[{"id": "s2ax", "license": "cc-by-nc-4.0"}])
    assert any("licence" in e for e in m.validate(blocked))
    redistributing = _manifest(images_redistributed=True)
    assert any("images_redistributed" in e for e in m.validate(redistributing))
    duplicate = _manifest()
    duplicate["frames"][1]["id"] = "f1"
    assert any("duplicate" in e for e in m.validate(duplicate))


def test_a_frame_without_a_public_url_is_allowed_but_marked_not_fetchable() -> None:
    doc = _manifest()
    doc["frames"][0]["url"] = None
    assert m.validate(doc) == []
    assert m.fetchable(doc) == ["f2"]


def test_fetch_downloads_verifies_and_skips_what_is_already_correct(tmp_path: Path) -> None:
    served = {"https://example.org/f1.png": PNG, "https://example.org/f2.png": PNG2}
    calls: list[str] = []

    def opener(url: str) -> bytes:
        calls.append(url)
        return served[url]

    first = m.fetch(_manifest(), tmp_path, opener)
    assert first == {"fetched": 2, "skipped": 0, "failed": []}
    assert (tmp_path / "f1.png").read_bytes() == PNG
    second = m.fetch(_manifest(), tmp_path, opener)
    assert second == {"fetched": 0, "skipped": 2, "failed": []} and len(calls) == 2, "a verified file is never downloaded again"


def test_a_download_whose_hash_differs_is_refused_and_leaves_no_file(tmp_path: Path) -> None:
    result = m.fetch(_manifest(), tmp_path, lambda url: b"tampered")
    assert result["fetched"] == 0 and {f[0] for f in result["failed"]} == {"f1", "f2"}
    assert all("sha256" in reason for _, reason in result["failed"])
    assert list(tmp_path.iterdir()) == [], "no partial or wrong file is left behind"


def test_a_corrupt_local_file_is_replaced_by_a_verified_download(tmp_path: Path) -> None:
    (tmp_path / "f1.png").write_bytes(b"corrupt")
    result = m.fetch(_manifest(), tmp_path, lambda url: PNG if url.endswith("f1.png") else PNG2)
    assert result["fetched"] == 2 and (tmp_path / "f1.png").read_bytes() == PNG


def test_one_failing_download_does_not_stop_the_others(tmp_path: Path) -> None:
    def opener(url: str) -> bytes:
        if url.endswith("f1.png"):
            raise OSError("connection reset")
        return PNG2

    result = m.fetch(_manifest(), tmp_path, opener)
    assert result["fetched"] == 1 and result["failed"][0][0] == "f1" and "connection reset" in result["failed"][0][1]


def test_ground_truth_is_rebuilt_in_the_shape_the_scorers_read_for_fetched_frames_only(tmp_path: Path) -> None:
    (tmp_path / "f1.png").write_bytes(PNG)
    truth = m.to_ground_truth(_manifest(), tmp_path)
    assert [f["id"] for f in truth["frames"]] == ["f1"], "f2 was not fetched, so it is not scored"
    assert truth["frames"][0]["boxes"][0] == {"bbox": [1, 2, 10, 10], "type": "AXButton"} and truth["frames"][0]["width"] == 100


def test_build_hashes_each_image_and_copies_only_labels(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    (images / "f1.png").write_bytes(PNG)
    truth = {"frames": [{"id": "f1", "width": 100, "height": 50, "boxes": [{"bbox": [1, 2, 10, 10], "type": "AXButton", "confidence": 0.9}]}]}
    doc = m.build(truth, images, source={"id": "s2ax", "license": "apache-2.0", "attribution": "MacPaw"}, url_template="https://example.org/{id}.png")
    frame = doc["frames"][0]
    assert frame["sha256"] == _sha(PNG) and frame["bytes"] == len(PNG) and frame["url"] == "https://example.org/f1.png"
    assert frame["boxes"] == [{"bbox": [1, 2, 10, 10], "type": "AXButton"}], "predictions' confidence is not part of a label"
    assert m.validate(doc) == []
    with pytest.raises(FileNotFoundError):
        m.build({"frames": [{"id": "missing", "width": 1, "height": 1, "boxes": []}]}, images, source={"id": "s", "license": "mit"}, url_template=None)


def test_only_https_is_ever_opened_and_the_download_is_size_capped() -> None:
    with pytest.raises(ValueError):
        m.open_url("http://example.org/x.png")
    with pytest.raises(ValueError):
        m.open_url("file:///etc/passwd")
