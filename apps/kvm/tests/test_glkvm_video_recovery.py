import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class VideoRecoveryTest(unittest.TestCase):
    def test_release_requires_the_exact_idle_manual_capture_owner(self):
        from glkvm_video_recovery import check_release

        expected = (3277, 45239796, "observed-boot")
        manual = {
            "pid": 3277, "start_ticks": 45239796, "boot_id": "observed-boot",
            "manual_command": True, "capture_open": True, "readers": 0,
        }
        check_release(manual, expected)
        for change in ({"pid": 1234}, {"start_ticks": 2}, {"boot_id": "new-boot"},
                       {"readers": 1}, {"manual_command": False}, {"capture_open": False}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_release(manual | change, expected)

    def test_managed_release_refuses_a_recovered_capture_or_an_unrelated_child(self):
        from glkvm_video_recovery import check_managed_release

        expected = (3808, 45525740, "observed-boot", 1234)
        managed = {
            "pid": 3808, "start_ticks": 45525740, "boot_id": "observed-boot", "parent": 1234,
            "managed_command": True, "capture_open": True,
        }
        stalled = {"hdmi": {"signal": True}, "source": {"online": True, "captured_fps": 0},
                   "h264": {"online": False}}
        check_managed_release(managed, expected, stalled)
        with self.assertRaises(ValueError):
            check_managed_release(managed | {"parent": 1}, expected, stalled)
        with self.assertRaises(ValueError):
            check_managed_release(managed, expected, stalled | {"source": {"online": True, "captured_fps": 30}})
        with self.assertRaises(ValueError):
            check_managed_release(managed, expected, stalled | {"h264": {"online": True}})
