"""Run a saved Python source graph on offline input frames."""

import argparse
import ast
from contextlib import contextmanager, redirect_stdout
from importlib.abc import Loader, MetaPathFinder
from importlib.machinery import ModuleSpec
from importlib.util import spec_from_file_location
import json
from pathlib import Path
import signal
import sys
import threading
from types import ModuleType

SDK = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SDK))
import brain as br
from brain._definitions import definitions
from brain.source import read_binding_files, validate_binding_stubs
from adapters.runtime.inputs import bind_inputs, load_inputs


def emit(record):
    print(json.dumps(record, allow_nan=False, separators=(",", ":")), file=sys.__stdout__, flush=True)


class _SnapshotLoader(Loader):
    def __init__(self, path, content):
        self.path, self.content = path, content

    def exec_module(self, module):
        exec(compile(self.content, str(self.path), "exec", dont_inherit=True), module.__dict__)


class _GraphImports(MetaPathFinder):
    """Load only declared node modules from the same bytes that were fingerprinted."""

    def __init__(self, directory, files):
        self.directory, self.files = directory, files
        self.package = directory.name == "graph"
        self.loaded = {}

    def handles(self, name):
        return name in self.files or (self.package and (name == "node" or name.startswith("node.")))

    def find_spec(self, fullname, path=None, target=None):
        if fullname == "node" and self.package:
            # Use a namespace package so node/__init__.py is never executed.
            return ModuleSpec(fullname, loader=None, is_package=True)
        if fullname in self.files:
            location, content = self.files[fullname]
            return spec_from_file_location(fullname, location, loader=_SnapshotLoader(location, content))
        if self.handles(fullname):
            raise ModuleNotFoundError(f"Undeclared graph node module: {fullname}", name=fullname)

    @contextmanager
    def activate(self):
        prior = {name: sys.modules.pop(name) for name in tuple(sys.modules) if self.handles(name)}
        prior_path = sys.path[:]
        sys.modules.update(self.loaded)
        sys.meta_path.insert(0, self)
        sys.path.insert(1, str(self.directory))
        try:
            yield
        finally:
            sys.path[:] = prior_path
            sys.meta_path.remove(self)
            self.loaded = {name: sys.modules.pop(name) for name in tuple(sys.modules) if self.handles(name)}
            sys.modules.update(prior)


class Graph:
    def __init__(self, args):
        self.args = args
        self.source = args.source.resolve(strict=True)
        self.reset()

    def reset(self):
        source = self.source.read_bytes()
        files, stubs = read_binding_files(self.source, source.decode("utf-8-sig"), runtime=True)
        bindings = {name: content for name, (_, content) in files.items()}
        if br.trace_record(source, [], None, bindings=bindings)["sourceHash"] != self.args.hash:
            raise ValueError("Source or native binding changed; refresh the blueprint")
        validate_binding_stubs({name: value.decode("utf-8-sig") for name, value in bindings.items()}, stubs)
        tree = ast.parse(source, filename=str(self.source))
        # A cached subgraph can silently omit events even when its caller is traced.
        if any(isinstance(fn, ast.FunctionDef) and len(fn.decorator_list) > 1 for fn in tree.body):
            for item in definitions(tree, {k: v.decode("utf-8-sig") for k, v in bindings.items()}).values():
                if len(item.fn.decorator_list) > 1:
                    raise ValueError(f"{item.fn.name}: stacked graph decorators are editing-only")
        imports = _GraphImports(self.source.parent, files)
        name = "_brain_studio_graph_"
        module = ModuleType(name)
        module.__file__, module.__package__ = str(self.source), ""
        with imports.activate():
            previous = sys.modules.get(name)
            sys.modules[name] = module
            try:
                exec(compile(source, str(self.source), "exec", dont_inherit=True), vars(module))
            finally:
                if previous is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = previous
        fn = vars(module).get(self.args.graph)
        if getattr(fn, "__brain__", {}).get("kind") not in ("Behavior", "Decision", "Skill"):
            raise ValueError(f"No decorated graph named {self.args.graph}")
        self.imports, self.fn = imports, fn

    def evaluate(self, inputs):
        self.record = None
        result = None
        with self.imports.activate(), br.trace() as events:
            try:
                result = self.fn(**inputs)
            finally:
                if events:
                    self.record = br.trace_file(self.source, events, result)
                    if self.record["sourceHash"] != self.args.hash:
                        raise ValueError("Source or binding changed during execution")
                    if any("error" in event for event in events) and sys.exc_info()[0]:
                        emit(self.record)
        if self.record is None:
            raise ValueError("Graph produced no trace events")
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--graph", required=True)
    parser.add_argument("--hash", required=True)
    parser.add_argument("--inputs", default="{}")
    parser.add_argument("--observe-only", action="store_true", help=argparse.SUPPRESS)
    for name in ("simulator", "url", "seat"):
        parser.add_argument(f"--{name}", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.observe_only or any(value is not None for value in (args.simulator, args.url, args.seat)):
        parser.error("The Python graph MuJoCo Pilot was retired. Use --inputs for Offline or deploy "
                     "compiled T2 policy graphs through RoboVerse.")
    raw_inputs = load_inputs(args.inputs)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    with redirect_stdout(sys.stderr):
        graph = Graph(args)
        frames = raw_inputs if isinstance(raw_inputs, list) else [raw_inputs]
        validated = [bind_inputs(graph.fn, inputs) for inputs in frames]
        for index, inputs in enumerate(validated):
            if index and stop.wait(.1):
                break
            graph.evaluate(inputs)
            graph.record["studioTick"] = index
            emit(graph.record)


if __name__ == "__main__":
    main()
