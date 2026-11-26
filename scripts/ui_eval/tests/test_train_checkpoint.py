from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import train_detector as t  # noqa: E402


class FakeModel:
    def __init__(self) -> None:
        self.saved: list[str] = []

    def save_pretrained(self, path: str) -> None:
        Path(path).mkdir(parents=True, exist_ok=True)
        (Path(path) / "weights.bin").write_text(f"w{len(self.saved)}")
        self.saved.append(str(path))


def test_each_epoch_checkpoint_replaces_the_previous_one_and_records_progress(tmp_path: Path) -> None:
    model, out = FakeModel(), tmp_path / "out"
    log = {"epochs": [{"epoch": 0, "mean_loss": 3.0}]}
    t.save_checkpoint(model, out, 0, log)
    log["epochs"].append({"epoch": 1, "mean_loss": 2.5})
    t.save_checkpoint(model, out, 1, log)
    progress = json.loads((out / "latest" / "progress.json").read_text())
    assert progress["epoch"] == 1 and progress["epochs"][-1]["mean_loss"] == 2.5
    assert (out / "latest" / "weights.bin").read_text() == "w1", "only the newest epoch is kept, so disk use stays bounded"
    assert not list(out.glob("latest.tmp*")), "the checkpoint is swapped in whole; no half-written folder remains"


def test_a_failed_save_leaves_the_previous_checkpoint_intact(tmp_path: Path) -> None:
    out = tmp_path / "out"
    t.save_checkpoint(FakeModel(), out, 0, {"epochs": []})

    class Broken(FakeModel):
        def save_pretrained(self, path: str) -> None:
            raise OSError("disk full")

    try:
        t.save_checkpoint(Broken(), out, 1, {"epochs": []})
    except OSError:
        pass
    assert json.loads((out / "latest" / "progress.json").read_text())["epoch"] == 0


def test_an_epoch_with_no_tiles_refuses_instead_of_saving_an_untrained_model() -> None:
    import pytest

    with pytest.raises(SystemExit, match="0 training tiles"):
        t.require_tiles([], 0, 1)
    t.require_tiles([{"frame": "f01"}], 0, 1)


def test_resuming_starts_after_the_last_finished_epoch(tmp_path: Path) -> None:
    out = tmp_path / "out"
    assert t.resume_epoch(out) == 0
    t.save_checkpoint(FakeModel(), out, 4, {"epochs": []})
    assert t.resume_epoch(out) == 5
