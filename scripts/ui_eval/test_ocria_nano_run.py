from __future__ import annotations

import dataclasses
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import ocria_nano_run as r  # noqa: E402


@dataclasses.dataclass
class Item:
    text: str
    x: float


class Plain:
    def __init__(self) -> None:
        self.pages = [Item("a", 1.0)]
        self._private = "hidden"


def test_results_of_any_shape_become_json_without_losing_the_structure() -> None:
    assert r.to_jsonable("text") == "text"
    assert r.to_jsonable({"a": [1, Item("t", 2.0)]}) == {"a": [1, {"text": "t", "x": 2.0}]}
    assert r.to_jsonable(Plain()) == {"pages": [{"text": "a", "x": 1.0}]}, "private attributes are dropped"
    assert r.to_jsonable(("x", 3)) == ["x", 3]


def test_every_image_is_parsed_repeatedly_and_every_time_is_kept_so_a_warm_floor_can_be_read(tmp_path: Path) -> None:
    images = [tmp_path / "a.png", tmp_path / "b.png"]
    for p in images:
        p.write_bytes(b"x")
    calls: list[str] = []
    clock = iter(range(0, 1000, 2))  # each parse takes exactly 2 "seconds"

    def parse(path: str) -> str:
        calls.append(path)
        return f"text of {Path(path).stem}"

    out = tmp_path / "out"
    summary = r.run(images, out, parse, repeats=3, clock=lambda: float(next(clock)))
    assert len(calls) == 6
    record = json.loads((out / "a.json").read_text())
    assert record["result"] == "text of a" and record["ms_each"] == [2000.0, 2000.0, 2000.0] and record["ms_floor"] == 2000.0
    assert summary["images"] == 2 and summary["ms_floor_median"] == 2000.0


def test_a_failure_on_one_image_is_recorded_and_the_rest_still_run(tmp_path: Path) -> None:
    good, bad = tmp_path / "good.png", tmp_path / "bad.png"
    good.write_bytes(b"x")
    bad.write_bytes(b"x")

    def parse(path: str) -> str:
        if "bad" in path:
            raise RuntimeError("cannot read")
        return "ok"

    out = tmp_path / "out"
    summary = r.run([bad, good], out, parse, repeats=1)
    assert json.loads((out / "bad.json").read_text())["error"] == "cannot read"
    assert json.loads((out / "good.json").read_text())["result"] == "ok" and summary["failed"] == 1


def test_a_missing_image_is_an_error_not_a_silent_skip(tmp_path: Path) -> None:
    try:
        r.run([tmp_path / "nope.png"], tmp_path / "out", lambda p: "x", repeats=1)
    except FileNotFoundError:
        return
    raise AssertionError("expected FileNotFoundError")
