import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class MultistreamProbeTest(unittest.TestCase):
    def test_cpu_delta_uses_elapsed_ticks_and_refuses_a_new_producer(self):
        from glkvm_multistream_probe import cpu_delta

        first = {"identity": [12, 1000], "time": 10.0, "producer_ticks": 120, "busy_ticks": 100, "total_ticks": 500}
        last = {"identity": [12, 1000], "time": 12.0, "producer_ticks": 150, "busy_ticks": 140, "total_ticks": 900}
        self.assertEqual(cpu_delta(first, last, ticks_per_second=100), {"producer_pct_one_core": 15.0, "host_busy_pct": 10.0})
        with self.assertRaises(ValueError):
            cpu_delta(first, last | {"identity": [12, 2000]}, ticks_per_second=100)
