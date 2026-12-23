"""T2 teacher-to-ROS projection tests without a running ROS graph."""

from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from adapters.ros2 import encode
from adapters.t2.ros_trace import RuntimeNames, source_actions, teacher_frames, to_trace


def line(**row):
    return json.dumps(row).encode() + b"\n"


def sample(tick=1, uid=51):
    return {"kind": "frame", "tick": tick, "observation": {"player_id": 2},
            "post_bt": {"leaves": [{"name": "Track", "uid": uid, "status": 1}]}}


HEADER = line(kind="header", schema="brain_teacher_v1", source="robocup_T2_native")
FOOTER = line(kind="footer", frames=1, dropped=0, write_failed=False)


class TeacherProjectionTest(unittest.TestCase):
    def test_projects_exact_node_ids_and_excludes_ambiguous_leaves(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, entry = root / "striker.xml", root / "game.xml"
            source.write_text(
                '<root><BehaviorTree ID="StrikerPlay"><Sequence><Action ID="Track"/>'
                '<Shared/><Condition ID="Look"/><SubTree ID="Other"/></Sequence></BehaviorTree></root>',
                encoding="utf-8")
            entry.write_text(
                '<root><include path="striker.xml"/><BehaviorTree ID="MainTree">'
                '<Sequence><Shared/><SubTree ID="StrikerPlay"/></Sequence></BehaviorTree></root>',
                encoding="utf-8")
            actions = source_actions(source, "StrikerPlay", entry)

        self.assertEqual(actions, {"Track": "0.0"})
        identities = RuntimeNames()
        frame = next(teacher_frames(BytesIO(HEADER + line(**sample()) + FOOTER)))
        identities.observe(frame["post_bt"]["leaves"])
        record = to_trace(frame, "StrikerPlay", actions, identities)
        self.assertEqual(json.loads(encode(record)), {
            "graph": "StrikerPlay", "player": 2, "tick": 1,
            "events": [{"node": "0.0", "values": {"action": "Track", "uid": 51, "status": "RUNNING"}}],
        })
        identities.observe(sample(tick=2, uid=52)["post_bt"]["leaves"])
        self.assertIsNone(to_trace(frame, "StrikerPlay", actions, identities))

    def test_follow_waits_for_partial_records_and_requires_native_header(self):
        frame = line(**sample())
        stream = BytesIO(HEADER + frame[:15])

        def append():
            offset = stream.tell()
            stream.seek(0, 2)
            stream.write(frame[15:] + FOOTER)
            stream.seek(offset)

        self.assertEqual(list(teacher_frames(stream, append)), [sample()])
        with self.assertRaisesRegex(ValueError, "native T2"):
            list(teacher_frames(BytesIO(line(kind="header", schema="brain_teacher_v1"))))
        with self.assertRaisesRegex(ValueError, "complete footer"):
            list(teacher_frames(BytesIO(HEADER + frame)))


if __name__ == "__main__":
    unittest.main()
