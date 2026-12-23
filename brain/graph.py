"""Opt-in call traces without an interpreter or changes to Python control flow."""

from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from hashlib import sha256
from inspect import signature
from math import isfinite
from pathlib import Path
import sys


_events = ContextVar("brain_events", default=None)
_caller = ContextVar("brain_caller", default=None)


def _snapshot(value):
    """Capture built-in values without running user-defined copy or repr hooks."""
    budget = 2048

    def copy(item, depth=0):
        nonlocal budget
        budget -= 1
        if budget < 0 or depth > 8:
            return "<truncated>"
        kind = type(item)
        if item is None or kind in (bool, str):
            return item
        if kind is int:
            return item if abs(item) < 2**53 else "<integer outside JS range>"
        if kind is float:
            return item if isfinite(item) else "<non-finite>"
        if kind in (tuple, list) and len(item) <= budget:
            return [copy(child, depth + 1) for child in item]
        if kind is dict and len(item) <= budget and all(type(k) is str for k in item):
            return {key: copy(child, depth + 1) for key, child in item.items()}
        return "<not captured>"

    try:
        return copy(value)
    except RuntimeError:
        return "<changed during capture>"


def _utf8(text):
    if isinstance(text, bytes):
        text = text.decode("utf-8")
    return text.removeprefix("\ufeff").encode("utf-8")


def trace_record(source, events, result, *, bindings=None):
    """Bind calls to the editor snapshot, including the imported node sources."""
    import ast
    from ._definitions import STANDARD_MODULE, standard_digest
    data = _utf8(source)
    digest = sha256(data)
    for name, text in sorted((bindings or {}).items()):
        digest.update(b"\0" + name.encode("ascii") + b"\0" + _utf8(text))
    if b"std" in data and any(isinstance(s, ast.ImportFrom) and s.module == STANDARD_MODULE
                              for s in ast.parse(data).body):
        digest.update(b"\0brain.std\0" + standard_digest().encode("ascii"))
    return {"sourceHash": digest.hexdigest(), "events": events, "result": _snapshot(result)}


def trace_file(path, events, result):
    """Reject changes since the graph and native nodes were loaded."""
    from .source import read_binding_files

    if not isinstance(events, _TraceEvents) or not events.modules:
        raise ValueError("trace_file requires the original br.trace() events from a top-level graph")
    path = Path(path)
    source = path.read_bytes()
    # Timestamp-based .pyc caches can contain a different same-length program.
    # Check the whole module (including defaults and ordinary node bodies), not
    # just the graph function. Compiling here does not execute the module.
    current = compile(source, str(path), "exec", dont_inherit=True)
    if any(module != current for module in events.modules.values()):
        raise ValueError("Python graph differs from the loaded program; restart with a clean cache")
    files, _ = read_binding_files(path, source.decode("utf-8-sig"), runtime=True)
    bindings = {name: content for name, (_, content) in files.items()}
    if not events.bindings.issubset({sha256(text).digest() for text in bindings.values()}):
        raise ValueError("C++ binding changed after import; restart and record again")
    node_sources = {node_path: content for node_path, content in files.values()}
    node_sources[path.resolve()] = source
    from ._definitions import STANDARD_PATH
    if any(filename and Path(filename).resolve() == STANDARD_PATH.resolve() for filename, _ in events.node_modules):
        node_sources[STANDARD_PATH.resolve()] = STANDARD_PATH.read_bytes()
    for filename, module in events.node_modules:
        content = node_sources.get(Path(filename).resolve()) if filename else None
        if content is None or module is None or compile(content, module.co_filename, "exec", dont_inherit=True) != module:
            raise ValueError(f"Python node differs from the loaded graph or bindings: {filename}")
    return trace_record(source, events, result, bindings=bindings)


class _TraceEvents(list):
    def __init__(self):
        super().__init__()
        self.modules = {}
        self.bindings = set()
        self.node_modules = set()


def _declaring_module(fn):
    # Keep only the code object, never the frame or its locals.
    frame = sys._getframe(1)
    while frame:
        if frame.f_globals is fn.__globals__ and frame.f_code.co_name == "<module>":
            return frame.f_code
        frame = frame.f_back
    return None


@contextmanager
def trace():
    """Collect calls in execution order with snapshots of their JSON-like values."""
    events = _TraceEvents()
    token = _events.set(events)
    root = _caller.set(None)
    try:
        yield events
    finally:
        _caller.reset(root)
        _events.reset(token)


def _decorate(fn, kind, label, category, params):
    sig = signature(fn)
    name = fn.__name__
    is_graph = kind != "Node"
    module = _declaring_module(fn)
    filename = fn.__globals__.get("__file__")
    binding = fn.__globals__.get("__brain_binding_hash__")

    @wraps(fn)
    def call(*args, **kwargs):
        events = _events.get()
        if events is None:
            return fn(*args, **kwargs)
        parent = _caller.get()
        if is_graph:
            events.modules[id(module)] = module
        elif type(binding) is bytes:
            events.bindings.add(binding)
        elif parent:
            events.node_modules.add((filename, module))
        bound = sig.bind(*args, **kwargs)
        bound.apply_defaults()
        records = []
        if parent:
            line = sys._getframe(1).f_lineno
            records.append({"graph": parent, "node": f"call:{line}", "line": line})
        if is_graph:
            records.append({"graph": name, "node": "entry", "line": fn.__code__.co_firstlineno})
        inputs = _snapshot(bound.arguments)
        for record in records:
            record.update(function=name, inputs=inputs)
            events.append(record)
        token = _caller.set(name if is_graph else None)
        try:
            result = fn(*args, **kwargs)
            output = _snapshot(result)
            for record in records:
                record["output"] = output
            return result
        except Exception as exc:
            for record in records:
                record["error"] = type(exc).__name__
            raise
        finally:
            _caller.reset(token)

    call.__brain__ = {"kind": kind, "label": label or name, "category": category, "params": params}
    return call


def _graph(kind):
    def graph(fn=None, *, label=None, params=None, pilot=False):
        if type(pilot) is not bool:
            raise TypeError("pilot must be a bool")

        def decorate(func):
            if pilot and signature(func).return_annotation not in (str, dict, "str", "dict"):
                raise TypeError("Pilot graphs must return str or dict")
            call = _decorate(func, kind, label, kind, params or {})
            call.__brain__["pilot"] = pilot
            return call
        return decorate if fn is None else decorate(fn)
    return graph


behavior_graph = _graph("Behavior")
decision_graph = _graph("Decision")
skill_graph = _graph("Skill")
