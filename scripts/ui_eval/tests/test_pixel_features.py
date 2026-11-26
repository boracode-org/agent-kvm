from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import pixel_features as p  # noqa: E402


def _canvas() -> np.ndarray:
    g = np.full((400, 600), 60, dtype=np.uint8)
    g[100:140, 50:250] = 60                       # empty cell with a bright outline
    g[100, 50:250] = g[139, 50:250] = 220
    g[100:140, 50] = g[100:140, 249] = 220
    g[200:240, 50:250] = 60                       # a text-like field: outline plus busy interior
    g[200, 50:250] = g[239, 50:250] = 220
    g[200:240, 50] = g[200:240, 249] = 220
    for x in range(60, 240, 10):
        g[212:228, x : x + 4] = 230
    g[300:340, 300:400] = 150                     # filled button with a dark drop shadow below
    g[340:346, 300:400] = 20
    return g


def _row(box):
    return dict(zip(p.NAMES, p.box_features(_canvas(), [box])[0]))


def test_an_empty_outlined_cell_has_a_strong_border_and_a_quiet_interior() -> None:
    r = _row([50, 100, 200, 40])
    assert r["border_edge"] > 0.5 and r["interior_edge"] < 0.05 and r["edge_ratio"] > 5


def test_a_text_field_has_a_busy_interior_unlike_the_empty_cell() -> None:
    assert _row([50, 200, 200, 40])["interior_edge"] > 5 * _row([50, 100, 200, 40])["interior_edge"] + 0.02


def test_a_drop_shadow_shows_as_a_darker_ring_below_than_above() -> None:
    r = _row([300, 300, 100, 40])
    assert r["below_minus_above"] < -20, "the strip under a raised control is darker than the strip above it"
    assert _row([50, 100, 200, 40])["below_minus_above"] > -5


def test_features_are_one_row_per_box_finite_and_safe_at_the_image_edge() -> None:
    boxes = [[0, 0, 30, 20], [590, 390, 10, 10], [10, 10, 1, 1], [5000, 5000, 20, 20]]
    out = p.box_features(_canvas(), boxes)
    assert out.shape == (4, len(p.NAMES)) and np.isfinite(out).all()


def test_every_feature_is_scale_free_so_a_different_screen_size_does_not_change_its_meaning() -> None:
    small = p.box_features(_canvas(), [[50, 100, 200, 40]])[0]
    big_img = np.kron(_canvas(), np.ones((2, 2), dtype=np.uint8))
    big = p.box_features(big_img, [[100, 200, 400, 80]])[0]
    names = dict(zip(p.NAMES, zip(small, big)))
    assert abs(names["interior_edge"][0] - names["interior_edge"][1]) < 0.05 and abs(names["border_edge"][0] - names["border_edge"][1]) < 0.35
