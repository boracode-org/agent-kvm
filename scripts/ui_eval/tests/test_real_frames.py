from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import real_frames as r  # noqa: E402


def _save(path: Path, grey: int, size: tuple[int, int] = (64, 36), fmt: str = "PNG", dot: int | None = None) -> None:
    image = Image.new("RGB", size, (grey, grey, grey))
    if dot is not None:
        image.putpixel((1, 1), (dot, dot, dot))
    image.save(path, fmt)


def test_exact_copies_and_a_cursor_sized_change_collapse_to_one_near_group_while_a_different_screen_stays_separate(tmp_path: Path) -> None:
    _save(tmp_path / "a.png", 40)
    _save(tmp_path / "a-copy.png", 40)
    _save(tmp_path / "a-cursor.png", 40, dot=255)
    _save(tmp_path / "b.png", 200)
    result = r.inventory([tmp_path], near=6.0)
    assert result["frames"] == 4
    assert result["exact_distinct"] == 3, "a-copy shares a hash with a; the cursor change makes a third"
    assert result["near_groups"] == 2
    assert len(result["distinct"]) == 2


def test_non_image_files_are_ignored_and_sizes_are_reported(tmp_path: Path) -> None:
    _save(tmp_path / "x.png", 10, size=(80, 45))
    (tmp_path / "notes.txt").write_text("not an image")
    result = r.inventory([tmp_path], near=6.0)
    assert result["frames"] == 1 and result["sizes"] == [(80, 45)]


def test_the_largest_file_of_a_near_group_is_the_one_kept(tmp_path: Path) -> None:
    _save(tmp_path / "small.png", 40)
    image = Image.new("RGB", (64, 36), (40, 40, 40))
    for x in range(0, 64, 2):
        image.putpixel((x, 5), (45, 45, 45))
    image.save(tmp_path / "busy.png")
    result = r.inventory([tmp_path], near=6.0)
    assert result["near_groups"] == 1
    assert result["distinct"][0].endswith(max(("small.png", "busy.png"), key=lambda n: (tmp_path / n).stat().st_size))
