"""Exercise native C++ nodes through a real saved Python decision graph."""

from hashlib import sha256
import json
import os
from pathlib import Path
import py_compile
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from brain.cpp import _binding, bind
from brain._native import Library
from brain.source import edit_source, inspect_source


ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "vscode" / "examples" / "cpp-source"


def compiler():
    command = os.environ.get("CXX") or "c++"
    if not shutil.which(command):
        raise unittest.SkipTest("C++ compiler not found; set CXX")
    return command


def run(command, *, cwd=ROOT, error=None):
    result = subprocess.run(command, cwd=cwd, text=True, capture_output=True, timeout=90,
                            env={**os.environ, "PYTHONPATH": str(ROOT)})
    if error is not None:
        if not result.returncode or error not in result.stderr:
            raise AssertionError(f"Expected {error!r} from {command!r}:\n{result.stdout}{result.stderr}")
    elif result.returncode != 0:
        raise AssertionError(f"{command!r} exited {result.returncode}:\n{result.stdout}{result.stderr}")
    return result.stdout


def build_cpp(path, *, error=None):
    run([sys.executable, "-B", "-m", "brain.cpp", "build", str(path)], error=error)


def fingerprint(source, bindings):
    digest = sha256(source)
    for name, text in sorted(bindings.items()):
        digest.update(b"\0" + name.encode("ascii") + b"\0" + text)
    return digest.hexdigest()


class CppNodeContract(unittest.TestCase):
    def test_cpp17_abi(self):
        command = compiler()
        with TemporaryDirectory() as tmp:
            binary = Path(tmp) / ("contract.exe" if os.name == "nt" else "contract")
            run([command, "-std=c++17", "-Wall", "-Wextra", "-Werror", "-pedantic",
                 "-Ibrain/include", "test/cpp_node_contract.cpp", "-o", str(binary)])
            run([str(binary)])

    def test_roles_in_bindings_and_invalid_declarations(self):
        command = compiler()
        if sys.platform not in ("darwin", "linux"):
            self.skipTest("shared libraries require macOS or Linux")
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / "roles.cpp"
            library = folder / ("roles.dylib" if sys.platform == "darwin" else "roles.so")
            flag = "-dynamiclib" if sys.platform == "darwin" else "-shared"
            declarations = '''#include <brain/node.hpp>
bool condition() { return true; }
double score() { return 1.0; }
int legacy() { return 2; }
BRAIN_NODE_LIBRARY(
  BRAIN_NODE_ROLE(condition, brain::role::condition, "Test", "Condition"),
  BRAIN_NODE_ROLE(score, brain::role::scorer, "Test", "Score"),
  BRAIN_NODE(legacy, "Test", "Legacy"))
'''
            source.write_text(declarations)
            compile_cmd = [command, "-std=c++17", flag, "-fPIC", "-Ibrain/include", str(source), "-o", str(library)]
            run(compile_cmd)
            native = Library(library)
            stub = _binding(native)
            wrapper = _binding(native, library.name, "digest")
            for text in (stub, wrapper):
                self.assertIn("role='condition'", text)
                self.assertIn("role='scorer'", text)
                self.assertIn("@_br.node(category='Test', label='Legacy', params={})", text)
            for bad, message in [("brain::role::condition", "A condition node must return bool"),
                                 ("brain::role::scorer", "A scorer node must return")]:
                invalid = (declarations.replace("BRAIN_NODE_ROLE(condition, brain::role::condition",
                                                "BRAIN_NODE_ROLE(condition, " + bad)
                           if bad.endswith("scorer") else
                           declarations.replace("BRAIN_NODE_ROLE(score, brain::role::scorer",
                                                "BRAIN_NODE_ROLE(score, " + bad))
                source.write_text(invalid)
                run(compile_cmd, error=message)
            source.write_text(declarations.replace("brain::role::condition", "static_cast<brain::role>(99)"))
            run(compile_cmd, error="Invalid Brain node role")


class CppSource(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if sys.platform not in ("darwin", "linux"):
            raise unittest.SkipTest("brain.cpp build requires macOS or Linux")
        compiler()
        folder = TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.folder = Path(folder.name)
        cpp = cls.folder / "football.cpp"
        cls.graph = cls.folder / "decision.py"
        cls.binding = cls.folder / "football_nodes.py"
        shutil.copyfile(EXAMPLE / cpp.name, cpp)
        shutil.copyfile(EXAMPLE / cls.graph.name, cls.graph)
        cls.source_bytes = cls.graph.read_bytes()
        cls.text = cls.source_bytes.decode("utf-8")
        build_cpp(cpp)
        cls.binding_bytes = cls.binding.read_bytes()
        cls.bindings = {cls.binding.stem: cls.binding_bytes.decode("utf-8")}

    def test_edit_call_and_replay_real_cpp_result(self):
        model = inspect_source(self.text, bindings=self.bindings)
        self.assertEqual(model["diagnostics"], [])
        self.assertEqual(model["entry"], "decide")
        graph, = model["graphs"]
        call = next(node for node in graph["nodes"] if node.get("function") == "can_shoot")
        branch = next(node for node in graph["nodes"] if node["kind"] == "Branch")
        self.assertIn([call["id"], "result", branch["id"], "condition"], graph["links"])
        self.assertEqual(call["label"], "In shooting range")
        self.assertEqual(call["detail"], "Decision")
        self.assertEqual(call["binding"], "football_nodes")
        self.assertEqual([(p["id"], p["type"]) for p in call["inputs"] if p["type"] != "exec"],
                         [("distance", "float"), ("radius", "float")])
        self.assertIn({"id": "result", "label": "result", "type": "bool"}, call["outputs"])
        radius, = call["params"]
        self.assertEqual(radius, {"id": "radius", "label": "radius", "value": 0.65,
                                  "min": 0.1, "max": 4.0, "step": 0.05, "unit": "m",
                                  "editable": True})
        self.assertIn("add_margin", [item["id"] for item in inspect_source(
            self.bindings["football_nodes"])["catalog"]])

        request = {"graph": "decide", "node": call["id"], "op": "param", "param": "radius",
                   "value": 1.5}
        changed = edit_source(self.text, request, bindings=self.bindings)
        self.assertEqual(changed, self.text.replace("radius=0.65", "radius=1.5"))
        with self.assertRaises(ValueError):
            edit_source(self.text, dict(request, value=4.1), bindings=self.bindings)

        before = self.run_graph()
        self.addCleanup(self.graph.write_bytes, self.source_bytes)
        changed_bytes = changed.encode("utf-8")
        self.graph.write_bytes(changed_bytes)
        after = self.run_graph()

        bindings = {"football_nodes": self.binding_bytes}
        self.assertEqual(before["sourceHash"], fingerprint(self.source_bytes, bindings))
        self.assertEqual(after["sourceHash"], fingerprint(changed_bytes, bindings))
        self.assertNotEqual(before["sourceHash"], sha256(self.source_bytes).hexdigest())
        self.assertNotEqual(before["sourceHash"], after["sourceHash"])
        for record, action, value, can_shoot in (
            (before, "Chase", 0.65, False),
            (after, "Shoot", 1.5, True),
        ):
            with self.subTest(action=action):
                self.assertEqual(record["result"], action)
                self.assertIn({"graph": "decide", "node": call["id"], "line": call["line"],
                               "function": "can_shoot", "inputs": {"distance": 1.2, "radius": value},
                               "output": can_shoot}, record["events"])
        self.assertEqual(self.binding.read_bytes(), self.binding_bytes)

    def test_default_is_read_only_and_bad_imports_are_rejected(self):
        inherited = self.text.replace(", radius=0.65", "")
        model = inspect_source(inherited, bindings=self.bindings)
        self.assertEqual(model["diagnostics"], [])
        native = next(item for item in model["catalog"] if item["id"] == "can_shoot")
        call = next(node for node in model["graphs"][0]["nodes"] if node.get("function") == "can_shoot")
        for params in (native["params"], call["params"]):
            self.assertEqual(params[0]["value"], 0.65)
            self.assertFalse(params[0]["editable"])
        change_default = {"op": "default", "node": "can_shoot", "param": "radius", "value": 1.5}
        with self.assertRaises(ValueError):
            edit_source(inherited, change_default, bindings=self.bindings)
        with self.assertRaises(ValueError):
            edit_source(self.bindings["football_nodes"], change_default)
        with self.assertRaises(ValueError):
            edit_source(inherited, {"op": "param", "graph": "decide", "node": call["id"],
                                    "param": "radius", "value": 1.5}, bindings=self.bindings)

        imported = next(line for line in self.text.splitlines() if line.startswith("from football_nodes "))
        cases = [
            (self.text, {}, "Missing football_nodes.py"),
            (self.text, {"football_nodes": "raise AssertionError('not generated')\n"},
             "not a generated Brain C++ binding"),
            (self.text.replace(imported, imported.replace("can_shoot", "missing")), self.bindings,
             "unknown C++ node"),
            (self.text.replace(imported, imported.replace("can_shoot", "can_shoot as shoot")), self.bindings,
             "import C++ nodes explicitly"),
        ]
        for source, bindings, diagnostic in cases:
            with self.subTest(diagnostic=diagnostic):
                model = inspect_source(source, bindings=bindings)
                self.assertEqual(model["graphs"], [])
                self.assertIn(diagnostic, "\n".join(model["diagnostics"]))

    def test_runtime_checks_values_and_refuses_a_replaced_library(self):
        check = """\
import json
from football_nodes import add_margin, can_shoot

errors = []
for args in [(True, 0.65), (1.2, float("nan")), (1.2, 4.1)]:
    try:
        can_shoot(*args)
    except ValueError as error:
        errors.append(str(error))
print(json.dumps([can_shoot(0.5), can_shoot(1.2), add_margin(1.0), errors]))
"""
        valid_near, valid_far, margin, errors = json.loads(run(
            [sys.executable, "-B", "-c", check], cwd=self.folder))
        self.assertIs(valid_near, True)
        self.assertIs(valid_far, False)
        self.assertAlmostEqual(margin, 1.2)
        self.assertEqual(len(errors), 3)

        library, = [path for path in self.folder.iterdir() if path.suffix in (".dylib", ".so")]
        self.addCleanup(library.write_bytes, library.read_bytes())
        library.write_bytes(b"not the binary that generated the binding")
        import_check = """\
try:
    import football_nodes
except ImportError as error:
    print(error)
"""
        message = run([sys.executable, "-B", "-c", import_check], cwd=self.folder)
        self.assertIn("C++ node library hash mismatch", message)

    def test_trace_rejects_a_binding_replaced_after_the_call(self):
        with TemporaryDirectory() as tmp:
            folder, replacement = self.rebuilt_example(Path(tmp))
            check = """\
import json
from pathlib import Path
import sys

import brain as br
from decision import decide

with br.trace() as events:
    result = decide(1.2)
Path(sys.argv[1]).replace("football_nodes.py")
try:
    record = br.trace_file("decision.py", events, result)
except ValueError:
    print(json.dumps([result, "ValueError"]))
else:
    print(json.dumps([result, record["sourceHash"]]))
"""
            self.assertEqual(json.loads(run(
                [sys.executable, "-B", "-c", check, str(replacement)], cwd=folder)),
                ["Chase", "ValueError"])

    def test_timestamp_cache_does_not_run_the_old_binding(self):
        with TemporaryDirectory() as tmp:
            folder, replacement = self.rebuilt_example(Path(tmp))
            binding = folder / self.binding.name
            self.assertEqual(binding.stat().st_size, replacement.stat().st_size)
            timestamp = 1_700_000_000
            os.utime(binding, (timestamp, timestamp))
            cache = Path(py_compile.compile(str(binding), doraise=True,
                                            invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP))
            replacement.replace(binding)
            os.utime(binding, (timestamp, timestamp))
            self.assertTrue(cache.is_file())

            check = """\
from decision import decide
print(decide(1.2))
"""
            guarded = """\
try:
    from decision import decide
except ImportError:
    print("ImportError")
else:
    print(decide(1.2))
"""
            outcome = run([sys.executable, "-B", "-c", guarded], cwd=folder).strip()
            self.assertIn(outcome, ("Shoot", "ImportError"))
            cache.unlink(missing_ok=True)
            self.assertEqual(run([sys.executable, "-B", "-c", check], cwd=folder).strip(), "Shoot")

    def test_failed_build_preserves_the_working_binding_and_library(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp) / "project"
            shutil.copytree(self.folder, folder)
            native = folder / "football.cpp"
            source = native.read_text(encoding="utf-8")

            def published():
                return {path.name: sha256(path.read_bytes()).digest() for path in folder.iterdir()
                        if path.suffix in (".py", ".dylib", ".so")}

            previous = published()
            for changed, error in (
                ("#error intentional compile failure\n", "intentional compile failure"),
                (source.replace('param("radius", 0.65', 'param("radius", 8.0'),
                 "Value outside parameter bounds"),
                (source.replace('param("radius"', 'param("distance"'), "Duplicate input"),
            ):
                with self.subTest(error=error):
                    native.write_text(changed, encoding="utf-8")
                    build_cpp(native, error=error)
                    self.assertEqual(published(), previous)
            record = json.loads(run([sys.executable, "-B", str(folder / self.graph.name)], cwd=folder))
            self.assertEqual(record["result"], "Chase")

    def test_build_refuses_a_handwritten_binding(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            native = folder / "football.cpp"
            shutil.copyfile(EXAMPLE / native.name, native)
            handwritten = folder / self.binding.name
            content = b"# Handwritten user code\n"
            handwritten.write_bytes(content)
            build_cpp(native, error="Refusing to overwrite a handwritten file")
            self.assertEqual(handwritten.read_bytes(), content)
            self.assertEqual(set(folder.iterdir()), {native, handwritten})

    def test_bind_publishes_prebuilt_library_for_python_graph(self):
        library, = [path for path in self.folder.iterdir() if path.suffix in (".dylib", ".so")]
        original = library.read_bytes()
        digest = sha256(original).hexdigest()
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            output = folder / "t2_nodes.py"
            result = run([sys.executable, "-B", "-m", "brain.cpp", "bind", str(library),
                          "--output", str(output)])
            self.assertEqual(Path(result.strip()), output.resolve())
            sibling = folder / f"t2_nodes.{digest}{library.suffix}"
            self.assertEqual(sibling.read_bytes(), original)
            self.assertEqual(library.read_bytes(), original)
            generated = output.read_bytes()
            self.assertEqual(bind(library, output), output.resolve())
            self.assertEqual(output.read_bytes(), generated)
            self.assertEqual(set(folder.iterdir()), {output, sibling})

            text = self.text.replace("from football_nodes ", "from t2_nodes ")
            model = inspect_source(text, bindings={"t2_nodes": generated.decode("utf-8")})
            self.assertEqual(model["diagnostics"], [])
            graph = folder / "decision.py"
            graph.write_text(text, encoding="utf-8")
            record = json.loads(run([sys.executable, "-B", str(graph)], cwd=folder))
            self.assertEqual(record["result"], "Chase")
            self.assertEqual(record["sourceHash"], fingerprint(graph.read_bytes(), {"t2_nodes": generated}))

            broken = folder / ("broken" + library.suffix)
            broken.write_bytes(b"not a loadable library")
            with self.assertRaises(OSError):
                bind(broken, output)
            self.assertEqual(output.read_bytes(), generated)
            self.assertEqual(sibling.read_bytes(), original)
            self.assertEqual(set(folder.iterdir()), {output, sibling, graph, broken})

    def test_bind_rejects_unsafe_paths_and_library_names(self):
        library, = [path for path in self.folder.iterdir() if path.suffix in (".dylib", ".so")]
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            handwritten = folder / "t2_nodes.py"
            content = b"# Handwritten user code\n"
            handwritten.write_bytes(content)
            linked = folder / ("linked" + library.suffix)
            linked.symlink_to(library)
            wrong_suffix = folder / "library.txt"
            shutil.copyfile(library, wrong_suffix)
            output_link = folder / "fake_nodes.py"
            output_link.symlink_to(handwritten)
            for source, output, error in (
                (library, handwritten, "Refusing to overwrite a handwritten file"),
                (library, output_link, "Not a regular file"),
                (linked, handwritten, "Expected a regular"),
                (wrong_suffix, handwritten, "Expected a regular"),
                (library, folder / "decision.py", "ending in _nodes.py"),
                (library, folder / "invalid-module_nodes.py", "ending in _nodes.py"),
            ):
                with self.subTest(error=error, source=source.name, output=output.name):
                    with self.assertRaisesRegex(ValueError, error):
                        bind(source, output)
            self.assertEqual(handwritten.read_bytes(), content)
            self.assertTrue(output_link.is_symlink())
            self.assertEqual(set(folder.iterdir()), {handwritten, linked, wrong_suffix, output_link})

    def test_bind_respects_source_permissions_and_process_umask(self):
        library, = [path for path in self.folder.iterdir() if path.suffix in (".dylib", ".so")]
        script = """\
import os
import sys
from brain.cpp import bind

os.umask(int(sys.argv[1], 8))
bind(sys.argv[2], sys.argv[3])
"""
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / ("prebuilt" + library.suffix)
            shutil.copyfile(library, source)
            digest = sha256(source.read_bytes()).hexdigest()
            for name, source_mode, umask, expected in (
                ("shared", 0o6777, 0o027, 0o440),
                ("private", 0o600, 0o000, 0o400),
                ("masked", 0o644, 0o077, 0o400),
            ):
                with self.subTest(name=name):
                    source.chmod(source_mode)
                    output = folder / f"{name}_nodes.py"
                    sibling = folder / f"{output.stem}.{digest}{library.suffix}"
                    command = [sys.executable, "-B", "-c", script, oct(umask), str(source), str(output)]
                    run(command)
                    self.assertEqual(stat.S_IMODE(sibling.stat().st_mode), expected)
                    self.assertEqual(stat.S_IMODE(source.stat().st_mode), source_mode)
                    if name == "shared":
                        sibling.chmod(0o600)
                        run(command)
                        self.assertEqual(stat.S_IMODE(sibling.stat().st_mode), 0o600)

    def test_required_cpp_int_port_rejects_out_of_range_literals(self):
        source = """\
import brain as br
from score_nodes import score

@br.decision_graph
def decide() -> int:
    return score({})
"""
        with TemporaryDirectory() as tmp:
            native = Path(tmp) / "score.cpp"
            native.write_text("""\
#include <brain/node.hpp>
int score(int points) { return points; }
BRAIN_NODE_LIBRARY(BRAIN_NODE(score, "Test", "Score", brain::input("points")))
""", encoding="utf-8")
            build_cpp(native)
            bindings = {"score_nodes": native.with_name("score_nodes.py").read_text(encoding="utf-8")}
            self.assertEqual(inspect_source(source.format(-(2**31)), bindings=bindings)["diagnostics"], [])
            edge = source.format(2**31 - 1)
            model = inspect_source(edge, bindings=bindings)
            self.assertEqual(model["diagnostics"], [])
            call = next(node for node in model["graphs"][0]["nodes"] if node.get("function") == "score")
            for value in (-(2**31) - 1, 2**31):
                with self.subTest(value=value):
                    bad = inspect_source(source.format(value), bindings=bindings)
                    self.assertEqual(bad["graphs"], [])
                    self.assertIn("outside parameter bounds", "\n".join(bad["diagnostics"]))
                    with self.assertRaisesRegex(ValueError, "outside parameter bounds"):
                        edit_source(edge, {"graph": "decide", "node": call["id"], "op": "param",
                                           "param": "points", "value": value}, bindings=bindings)

    def rebuilt_example(self, root):
        before = root / "before"
        after = root / "after"
        shutil.copytree(self.folder, before)
        after.mkdir()
        native = before / "football.cpp"
        source = native.read_bytes()
        changed = source.replace(b"distance <= radius", b"distance >= radius")
        self.assertNotEqual(source, changed)
        rebuilt = after / native.name
        rebuilt.write_bytes(changed)
        build_cpp(rebuilt)
        for library in after.iterdir():
            if library.suffix in (".dylib", ".so"):
                shutil.copyfile(library, before / library.name)
        replacement = after / self.binding.name
        self.assertNotEqual(replacement.read_bytes(), self.binding_bytes)
        return before, replacement

    def run_graph(self):
        return json.loads(run([sys.executable, "-B", str(self.graph)], cwd=self.folder))


if __name__ == "__main__":
    unittest.main()
