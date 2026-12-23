"""Tests for the production T2 adapter boundary (no ROS dependency)."""

import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from time import monotonic, sleep
import unittest
from unittest.mock import patch

from adapters.t2.runtime import (
    RuntimeErrorDetail, Shutdown, Stopped, TeacherStream,
    child, find_binary, validate_source, verify_compiled_policies,
)


class RuntimeTest(unittest.TestCase):
    def test_native_program_must_contain_all_current_policy_fingerprints(self):
        from brain.native import compiler_digest
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "tools/brain_studio/source"
            source.mkdir(parents=True)
            stub = source / "t2_nodes.pyi"
            stub.write_bytes(b"catalog")
            names = ["striker.py", "receiver.py", "chase.py", "leaves.py"]
            markers = []
            for name in names:
                (source / name).write_bytes(name.encode())
                markers.append(f"brain-policy-v1:{hashlib.sha256(name.encode()).hexdigest()}:"
                               f"{hashlib.sha256(stub.read_bytes()).hexdigest()}:{compiler_digest()}:native".encode())
            (root / "build/brain").mkdir(parents=True)
            wiring = root / "src/brain/cmake/policy_graphs.cmake"
            wiring.parent.mkdir(parents=True)
            for binary in ("brain_node", "brain_replay"):
                path = root / "build/brain" / binary
                path.write_bytes(b"legacy")
                path.chmod(0o700)
                self.assertEqual(find_binary(root, binary, root), path)
                wiring.touch()
                with self.assertRaisesRegex(RuntimeErrorDetail, "重新构建"):
                    find_binary(root, binary, root)
                path.write_bytes(b"\0".join(markers))
                self.assertEqual(find_binary(root, binary, root), path)
                for stale in [*names, stub.name]:
                    target = source / stale
                    original = target.read_bytes()
                    target.write_bytes(original + b"edit")
                    with self.assertRaisesRegex(RuntimeErrorDetail, "重新构建"):
                        find_binary(root, binary, root)
                    target.write_bytes(original)
                with patch("brain.native.compiler_digest", return_value="0" * 64):
                    with self.assertRaisesRegex(RuntimeErrorDetail, "SDK"):
                        find_binary(root, binary, root)
                wiring.unlink()
                with self.assertRaisesRegex(RuntimeErrorDetail, "缺少原生策略构建文件"):
                    find_binary(root, binary, root)

    def test_graph_branch_traces_require_consistent_markers_and_an_explicit_opt_in(self):
        from brain.native import compiler_digest
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            binary = root / "brain_node"
            binary.write_bytes(b"legacy")
            with self.assertRaisesRegex(RuntimeErrorDetail, "缺少原生策略构建文件"):
                verify_compiled_policies(root, binary, trace_branches=True)
            wiring = root / "src/brain/cmake/policy_graphs.cmake"
            wiring.parent.mkdir(parents=True)
            wiring.touch()
            graphs = root / "src/brain/src/graph"
            graphs.mkdir(parents=True)
            markers = []
            for graph in ("receiver", "kickoff"):
                source = f"# {graph}\n"
                (graphs / f"{graph}.py").write_text(source)
                source_hash = hashlib.sha256(source.encode()).hexdigest()
                markers.append(f"brain-policy-v1:{source_hash}:none:{compiler_digest()}:native".encode())
            traced = [marker + b"_trace" for marker in markers]
            for records in (traced, [markers[0], traced[1]], markers + traced):
                binary.write_bytes(b"\0".join(records) + b"\0")
                with self.assertRaisesRegex(RuntimeErrorDetail, "追踪模式"):
                    verify_compiled_policies(root, binary)
                if records == traced:
                    verify_compiled_policies(root, binary, trace_branches=True)
                else:
                    with self.assertRaisesRegex(RuntimeErrorDetail, "追踪模式"):
                        verify_compiled_policies(root, binary, trace_branches=True)
            binary.write_bytes(b"\0".join(markers) + b"\0")
            verify_compiled_policies(root, binary)
            with self.assertRaisesRegex(RuntimeErrorDetail, "追踪模式"):
                verify_compiled_policies(root, binary, trace_branches=True)

    def test_native_program_checks_domain_fingerprints_including_pure_graphs(self):
        from brain.native import compiler_digest
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "src/brain/src"
            graph = source / "strategy/pass/receiver.py"
            stub = graph.with_name("receiver_nodes.pyi")
            pure = source / "team/tactical.py"
            binary = root / "build/brain/brain_replay"
            wiring = root / "src/brain/cmake/policy_graphs.cmake"
            for path in (graph, pure, binary, wiring):
                path.parent.mkdir(parents=True, exist_ok=True)
            wiring.touch()
            graph.write_bytes(b"from receiver_nodes import score\n")
            stub.write_bytes(b"catalog")
            pure.write_bytes(b"pass\n")
            graph.with_name("receiver_nodes.py").write_bytes(b"wrapper")
            graph.with_name("unrelated_nodes.pyi").write_bytes(b"unrelated")
            markers = []
            for path, catalog in ((graph, hashlib.sha256(stub.read_bytes()).hexdigest()), (pure, "none")):
                source_hash = hashlib.sha256(path.read_bytes()).hexdigest()
                markers.append(f"brain-policy-v1:{source_hash}:{catalog}:{compiler_digest()}:native".encode())
            binary.write_bytes(b"\0".join(markers))
            binary.chmod(0o700)
            self.assertEqual(find_binary(root, binary.name, root), binary)

            pure.unlink()
            with self.assertRaisesRegex(RuntimeErrorDetail, "多余的旧策略"):
                find_binary(root, binary.name, root)
            pure.write_bytes(b"pass\n")
            stub.unlink()
            with self.assertRaisesRegex(RuntimeErrorDetail, "receiver_nodes.pyi"):
                find_binary(root, binary.name, root)
            stub.write_bytes(b"catalog")
            duplicate = pure.with_name(graph.name)
            duplicate.write_bytes(graph.read_bytes())
            with self.assertRaisesRegex(RuntimeErrorDetail, "文件名重复"):
                find_binary(root, binary.name, root)
            duplicate.unlink()
            graph.unlink()
            graph.symlink_to(pure)
            with self.assertRaisesRegex(RuntimeErrorDetail, "符号链接"):
                find_binary(root, binary.name, root)

    def test_match_graph_checks_only_its_imported_project_signatures(self):
        from brain.native import binding_digest, compiler_digest
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            graph = root / "src/brain/src/graph/play.py"
            nodes = graph.parent.parent / "node"
            binary = root / "build/brain/brain_node"
            wiring = root / "src/brain/cmake/policy_graphs.cmake"
            for path in (graph.parent, nodes, binary.parent, wiring.parent):
                path.mkdir(parents=True)
            wiring.touch()
            graph.write_bytes(b"from node.shot_nodes import shoot\nfrom node.ball_nodes import known\n")
            signatures = {"node.shot_nodes": "shot", "node.ball_nodes": "ball"}
            for module, text in signatures.items():
                (nodes / f"{module[5:]}.pyi").write_text(text)
            source = hashlib.sha256(graph.read_bytes()).hexdigest()
            binary.write_bytes(f"brain-policy-v1:{source}:{binding_digest(signatures)}:{compiler_digest()}:native".encode())
            binary.chmod(0o700)
            (nodes / "unused_nodes.pyi").write_bytes(b"unreferenced")
            self.assertEqual(find_binary(root, binary.name, root), binary)
            for module, text in signatures.items():
                stub = nodes / f"{module[5:]}.pyi"
                stub.write_text("stale")
                with self.assertRaisesRegex(RuntimeErrorDetail, "重新构建"):
                    find_binary(root, binary.name, root)
                stub.write_text(text)

    def test_source_is_an_include_of_production_tree(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tree, included = root / "game.xml", root / "included.xml"
            source, unrelated = root / "striker.xml", root / "unrelated.xml"
            tree.write_text('<root><include path="included.xml"/><BehaviorTree ID="MainTree"/></root>')
            included.write_text('<root><include path="striker.xml"/></root>')
            definition = '<root><BehaviorTree ID="StrikerPlay"/></root>'
            source.write_text(definition)
            unrelated.write_text(definition)

            validate_source(source, tree, "StrikerPlay")
            with self.assertRaisesRegex(RuntimeErrorDetail, "not loaded"):
                validate_source(unrelated, tree, "StrikerPlay")
            with self.assertRaisesRegex(RuntimeErrorDetail, "does not define"):
                validate_source(source, tree, "AnotherTree")

    def test_stream_preserves_native_records_and_waits_for_complete_line(self):
        with tempfile.TemporaryDirectory() as temporary:
            root, output = Path(temporary), StringIO()
            capture = TeacherStream(root, output)
            self.addCleanup(capture.close)
            capture.drain()
            self.assertEqual(output.getvalue(), "")
            header = '{"kind":"header", "source":"robocup_T2_native"}\n'
            frame = '{"kind":"frame","tick":10}\n'
            footer = '{"kind":"footer","frames":1,"dropped":0,"write_failed":false}\n'
            with (root / "teacher_117_2_100.jsonl").open("w") as native:
                native.write(header + frame[:15])
                native.flush()
                capture.drain()
                self.assertEqual(output.getvalue(), header)
                with self.assertRaisesRegex(RuntimeErrorDetail, "did not finish"):
                    capture.verify_finished()
                native.write(frame[15:] + footer)
                native.flush()
                capture.drain()
                capture.drain()

            capture.verify_finished()
            self.assertEqual(output.getvalue(), header + frame + footer)
            self.assertEqual([json.loads(row)["kind"] for row in output.getvalue().splitlines()],
                             ["header", "frame", "footer"])

    def test_only_opted_in_header_is_annotated(self):
        with tempfile.TemporaryDirectory() as temporary:
            root, output = Path(temporary), StringIO()
            header = '{"kind":"header","source":"robocup_T2_native"}\n'
            frame = '{"kind": "frame", "tick": 1}\n'
            (root / "teacher_1.jsonl").write_text(header + frame)
            capture = TeacherStream(root, output, ["ChasePolicy"])
            try:
                capture.drain()
            finally:
                capture.close()
            self.assertEqual(json.loads(output.getvalue().splitlines()[0])["studioUniqueLeaves"], ["ChasePolicy"])
            self.assertTrue(output.getvalue().endswith(frame))

    def test_old_live_command_reports_migration_before_accessing_workspace(self):
        script = Path(__file__).resolve().parents[1] / "adapters/t2/runtime.py"
        result = subprocess.run(
            [sys.executable, "-B", script, "--source", "missing.xml", "--workspace", "missing",
             "--native", "missing", "--graph", "Main", "--simulator", "missing",
             "--url", "http://127.0.0.1:8798", "--seat", "red_2"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")
        self.assertIn("RoboVerse for live deployment/debugging or --tape for offline replay", result.stderr)

    @unittest.skipUnless(hasattr(os, "fork") and hasattr(os, "killpg"), "POSIX process groups")
    def test_shutdown_kills_term_resistant_descendants_with_or_without_leader(self):
        import fcntl

        script = """\
import fcntl, os, signal, sys
from pathlib import Path
if os.fork():
    if sys.argv[1] == "true":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    Path("parent-ready").touch()
    while True:
        signal.pause()
with open("descendant.lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    Path("child-ready").touch()
    while True:
        signal.pause()
"""
        for resistant in ("false", "true"):
            with self.subTest(resistant=resistant), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                with child([sys.executable, "-c", script, resistant], root, os.environ, root / "process.log",
                           stop_timeout=.05) as process:
                    deadline = monotonic() + 5
                    while not all((root / f"{name}-ready").exists() for name in ("parent", "child")):
                        self.assertLess(monotonic(), deadline)
                        sleep(.01)
                self.assertEqual(process.returncode, -(signal.SIGKILL if resistant == "true" else signal.SIGTERM))
                with (root / "descendant.lock").open() as lock:
                    deadline = monotonic() + 2
                    while True:
                        try:
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            break
                        except BlockingIOError:
                            self.assertLess(monotonic(), deadline, "a descendant survived shutdown")
                            sleep(.01)

    @unittest.skipUnless(hasattr(os, "killpg"), "POSIX process groups")
    def test_stop_at_spawn_unwinds_the_new_process(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            shutdown = Shutdown()
            spawn = subprocess.Popen
            launched = None

            def spawn_and_stop(*args, **kwargs):
                nonlocal launched
                launched = spawn(*args, **kwargs)
                shutdown.request(signal.SIGTERM, None)
                return launched

            with patch("adapters.t2.runtime.subprocess.Popen", side_effect=spawn_and_stop), self.assertRaises(Stopped):
                with child([sys.executable, "-c", "import time; time.sleep(30)"], root, os.environ,
                           root / "process.log", shutdown=shutdown):
                    self.fail("a shutdown requested during spawn cannot enter the session")
            self.assertIsNotNone(launched.returncode)


if __name__ == "__main__":
    unittest.main()
