from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import make_fold_dirs as m  # noqa: E402


def _data(tmp_path: Path, ids: list[str]) -> Path:
    data = tmp_path / "data"
    (data / "images").mkdir(parents=True)
    frames = []
    for i, fid in enumerate(ids):
        Image.new("RGB", (8, 8)).save(data / "images" / f"{fid}.png")
        frames.append({"id": fid, "width": 8, "height": 8, "boxes": [{"bbox": [i, i, 4, 4], "type": "AXButton"}]})
    (data / "ground_truth.json").write_text(json.dumps({"frames": frames}))
    return data


def test_each_fold_has_disjoint_train_and_test_folders_with_their_own_truth(tmp_path: Path) -> None:
    ids = ["f01", "f02", "f03", "f04", "f05", "f06"]
    data = _data(tmp_path, ids)
    out = tmp_path / "folds"
    made = m.make(data, out, k=3)
    assert len(made) == 3
    seen_test: list[str] = []
    for fold in made:
        train = {f["id"] for f in json.loads((out / fold / "train" / "ground_truth.json").read_text())["frames"]}
        test = {f["id"] for f in json.loads((out / fold / "test" / "ground_truth.json").read_text())["frames"]}
        assert train and test and not train & test
        assert all((out / fold / "train" / "images" / f"{i}.png").exists() for i in train)
        seen_test += sorted(test)
    assert sorted(seen_test) == ids, "every frame is held out exactly once"


def test_frames_that_share_an_app_layout_are_never_split_across_train_and_test(tmp_path: Path) -> None:
    data = _data(tmp_path, ["f01", "f02", "f03", "f04"])
    gt = json.loads((data / "ground_truth.json").read_text())
    for f in gt["frames"]:
        f["boxes"] = [{"bbox": [10, 10, 40, 20], "type": "AXButton"}, {"bbox": [60, 60, 40, 20], "type": "AXButton"}] if f["id"] in ("f01", "f02") else f["boxes"]
    (data / "ground_truth.json").write_text(json.dumps(gt))
    out = tmp_path / "folds"
    for fold in m.make(data, out, k=2):
        train = {f["id"] for f in json.loads((out / fold / "train" / "ground_truth.json").read_text())["frames"]}
        test = {f["id"] for f in json.loads((out / fold / "test" / "ground_truth.json").read_text())["frames"]}
        assert {"f01", "f02"} <= train or {"f01", "f02"} <= test
