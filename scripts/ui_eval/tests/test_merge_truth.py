from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import merge_truth as m  # noqa: E402


def test_frames_of_several_files_are_concatenated_and_a_repeated_frame_is_an_error(tmp_path: Path) -> None:
    a = {"frames": [{"id": "f01", "boxes": [{"bbox": [0, 0, 10, 10], "type": "AXButton"}]}]}
    b = {"frames": [{"id": "f09", "boxes": []}]}
    assert [f["id"] for f in m.merge([a, b])["frames"]] == ["f01", "f09"]
    with pytest.raises(ValueError):
        m.merge([a, a])
    (tmp_path / "a.json").write_text(json.dumps(a))
    (tmp_path / "b.json").write_text(json.dumps(b))
    assert m.main([str(tmp_path / "a.json"), str(tmp_path / "b.json"), "--out", str(tmp_path / "o.json")]) == 0
    assert len(json.loads((tmp_path / "o.json").read_text())["frames"]) == 2
