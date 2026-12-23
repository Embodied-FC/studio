"""Pure codec checks plus an opt-in, loopback-only rclpy/rclcpp test."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from adapters.ros2 import MAX_BYTES, TOPIC, TracePublisher, decode, encode

RECORD = {"graph": "Striker", "tick": 42, "player": 2, "sourceHash": "a" * 64,
          "events": [{"node": "0.0", "values": {"target": [1.2, 3.4]}},
                     {"node": "0.1", "values": {"decision": "传球", "valid": True}}]}


class Codec(unittest.TestCase):
    def test_round_trip(self):
        self.assertEqual(decode(encode(RECORD)), RECORD)
        simple = dict(graph="Find", player="red:1", tick=0, events=[dict(node="0", values={})])
        self.assertEqual(decode(encode(simple)), simple)

    def test_reject_invalid(self):
        for changes in (
            dict(graph=""), dict(tick=True), dict(player=-1), dict(tick=2**53),
            dict(events=[]), dict(sourceHash="wrong"), dict(command="move"),
            dict(events=[dict(node="a", values={})] * 257),
            dict(events=[dict(node="a", values={"n": float("nan")})]),
            dict(events=[dict(node="a", values={"large": "字" * MAX_BYTES})]),
            dict(events=[dict(node="a", values={"depth": [[[[[[[[[0]]]]]]]]]})]),
        ):
            with self.assertRaises(ValueError):
                encode(RECORD | changes)
        for malformed in ("not-json", "[]" * MAX_BYTES, "[" * 2000 + "]" * 2000):
            with self.assertRaises(ValueError):
                decode(malformed)


@unittest.skipUnless(os.getenv("BRAIN_ROS2_PEER"), "set BRAIN_ROS2_PEER for ROS 2 loopback")
class Loopback(unittest.TestCase):
    def test_python_cpp_python_jsonl(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {
            "ROS_DOMAIN_ID": str(20 + os.getpid() % 75),
            "ROS_LOCALHOST_ONLY": "1",
            "ROS_AUTOMATIC_DISCOVERY_RANGE": "LOCALHOST",
            "ROS_STATIC_PEERS": "",
            "ROS_LOG_DIR": directory,
            "RMW_IMPLEMENTATION": "rmw_cyclonedds_cpp",
            # The ROS middleware selects loopback; do not select it twice.
            "CYCLONEDDS_URI": "",
        }):
            import rclpy
            from rclpy.parameter import Parameter
            rclpy.init(args=[])
            node = rclpy.create_node("brain_trace_probe", parameter_overrides=[
                Parameter("use_sim_time", value=True)
            ])
            try:
                self.assertEqual(node.get_clock().now().nanoseconds, 0)
                publisher = TracePublisher(node, TOPIC + "/probe")
                self.assertFalse(publisher.try_publish({}))
                self.assertEqual(publisher.dropped, 1)
                log = Path(directory) / "trace.jsonl"
                processes = []
                try:
                    peer = subprocess.Popen([os.environ["BRAIN_ROS2_PEER"]], stdout=subprocess.PIPE,
                                            text=True, cwd=ROOT)
                    processes.append(peer)
                    recorder = subprocess.Popen([sys.executable, "-B", "-m", "adapters.ros2",
                                                 "record", str(log), "--count", "1", "--timeout", "12"],
                                                cwd=ROOT)
                    processes.append(recorder)
                    deadline = monotonic() + 15
                    next_send = 0
                    while recorder.poll() is None and monotonic() < deadline:
                        self.assertIsNone(peer.poll(), "C++ peer exited")
                        if monotonic() >= next_send:
                            self.assertTrue(publisher.try_publish(RECORD))
                            next_send = monotonic() + 0.1
                        rclpy.spin_once(node, timeout_sec=0.02)
                    self.assertEqual(recorder.poll(), 0, "recorder failed or timed out")
                    expected = decode(encode(RECORD))
                    expected["events"][-1]["values"]["via"] = "rclcpp"
                    self.assertEqual([decode(row) for row in log.read_text("utf-8").splitlines()],
                                     [expected])
                    self.assertEqual(json.loads(peer.stdout.readline()), RECORD)
                finally:
                    for process in processes:
                        if process.poll() is None:
                            process.terminate()
                        try:
                            process.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                        if process.stdout:
                            process.stdout.close()
            finally:
                node.destroy_node()
                rclpy.shutdown()


if __name__ == "__main__":
    unittest.main()
