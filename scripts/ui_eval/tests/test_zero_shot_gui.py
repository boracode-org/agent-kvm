from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import zero_shot_gui as z  # noqa: E402


def test_a_weights_file_whose_hash_does_not_match_the_pin_is_refused(tmp_path: Path) -> None:
    import hashlib

    import pytest

    f = tmp_path / "model.pt"
    f.write_bytes(b"weights")
    z.check_sha256(f, hashlib.sha256(b"weights").hexdigest())
    with pytest.raises(SystemExit):
        z.check_sha256(f, "0" * 64)


def _torch_style_zip(path: Path, payload: bytes) -> None:
    import zipfile

    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("archive/data.pkl", payload)


def test_a_pickle_that_imports_os_system_is_refused_without_running_it(tmp_path: Path) -> None:
    import pickle

    import pytest

    class Evil:
        def __reduce__(self):  # noqa: ANN204
            import os

            return (os.system, ("echo should-never-run",))

    f = tmp_path / "evil.pt"
    _torch_style_zip(f, pickle.dumps(Evil(), protocol=2))
    with pytest.raises(SystemExit, match="system"):
        z.scan_pickle_globals(f)


def test_a_dangerous_callable_inside_an_allowed_package_is_still_refused(tmp_path: Path) -> None:
    import pytest

    for payload in (b"ctorch.hub\nload\n.", b"cnumpy\nload\n.", b"cpathlib\nPath\n."):
        f = tmp_path / "x.pkl"
        f.write_bytes(payload)
        with pytest.raises(SystemExit, match="allow-list"):
            z.scan_pickle_globals(f)


def test_a_pickle_of_allowed_modules_passes_and_lists_them(tmp_path: Path) -> None:
    import collections
    import pickle

    f = tmp_path / "ok.pt"
    _torch_style_zip(f, pickle.dumps(collections.OrderedDict(a=1), protocol=2))
    assert "collections.OrderedDict" in z.scan_pickle_globals(f)


def test_the_python2_builtins_name_is_treated_as_builtins_but_still_checked() -> None:
    assert z._globals_in(b"c__builtin__\nset\n.") == {"__builtin__.set"}
    f_ok = b"c__builtin__\nset\n."
    f_bad = b"c__builtin__\neval\n."
    import pytest

    for payload, ok in ((f_ok, True), (f_bad, False)):
        path = Path(__file__).parent / "_tmp_builtin.pkl"
        path.write_bytes(payload)
        try:
            if ok:
                assert "builtins.set" in z.scan_pickle_globals(path)
            else:
                with pytest.raises(SystemExit, match="eval"):
                    z.scan_pickle_globals(path)
        finally:
            path.unlink()


def test_corners_become_x_y_w_h_and_empty_or_faint_boxes_are_dropped() -> None:
    boxes = z.to_boxes([[10, 20, 50, 40], [5, 5, 5, 9], [0, 0, 10, 10]], [0.9, 0.8, 0.001])
    assert boxes == [{"bbox": [10, 20, 40, 20], "confidence": 0.9, "type": "control"}]
