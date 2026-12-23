"""Starter policy build, live branch recording, and explicit source reload."""

from __future__ import annotations

import ast
import json
import logging
import math
import os
from collections import Counter
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from time import monotonic, time
from types import ModuleType
from uuid import UUID, uuid4

import brain as br
from brain.source import binding_names, inspect_source


GRAPH = "select_play"
BLUEPRINT = Path("efc_starter_team/strategy.py")
MANIFEST_SCHEMA = "efc_playtest_v1"
ACTIVE_SCHEMA = "efc_playtest_active_v1"
ACTIVE_FILE = "active-strategy.json"
REQUEST_FILE = "reload-request.json"
RESPONSE_FILE = "reload-response.json"
TRACE_FILE = "trace.jsonl"
_LOG = logging.getLogger(__name__)
_EVENTS: ContextVar[list | None] = ContextVar("playtest_graph_events", default=None)
_ACTIONS = {"receive", "search", "clear", "too_far", "blocked", "shoot",
            "press", "keeper", "support", "cover"}
_INPUTS = {
    "ball_known": True, "invited": False, "leading": True, "visible": True,
    "ball_distance": 0.5, "keeper": False, "forward": True, "own_box": False,
    "carrying": False, "goal_distance": 4.0, "lane": 1.0,
}


def read_json(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"Expected a JSON object: {path}")
    return value


def atomic_json(path: Path, value: dict) -> None:
    temporary = path.with_name(f".{path.name}.{uuid4().hex}")
    try:
        temporary.write_text(json.dumps(value, allow_nan=False) + "\n", encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _branch(line, value):
    taken = bool(value)
    if (events := _EVENTS.get()) is not None:
        events.append({"node": f"branch:{line}", "values": {"taken": taken}})
    return taken


def _return(line, value):
    if (events := _EVENTS.get()) is not None:
        events.append({"node": f"return:{line}", "values": {"output": value}})
    return value


class _InstrumentGraph(ast.NodeTransformer):
    """Record executed tests and returns at the same lines as the Blueprint."""

    @staticmethod
    def _probe(name, line, value):
        return ast.copy_location(
            ast.Call(ast.Name(name, ast.Load()), [ast.Constant(line), value], []), value)

    def visit_If(self, node):
        self.generic_visit(node)
        node.test = self._probe("_efc_branch", node.lineno, node.test)
        return node

    def visit_Return(self, node):
        if node.value is not None:
            node.value = self._probe("_efc_return", node.lineno, node.value)
        return node


def _check_plan(plan):
    if type(plan) is not dict or type(plan.get("intent")) is not str or plan["intent"] not in _ACTIONS:
        raise ValueError(f"{GRAPH} must return a plan with a supported intent")
    if plan["intent"] == "shoot":
        speed = plan.get("speed")
        if type(speed) not in (float, int) or not math.isfinite(speed) or not 0.1 <= speed <= 10.0:
            raise ValueError("The shoot plan requires a speed between 0.1 and 10 m/s")
    if set(plan) - {"intent", "speed"}:
        raise ValueError(f"{GRAPH} returned unexpected plan fields")
    return plan


@dataclass(frozen=True)
class Strategy:
    path: Path
    source_hash: str
    function: object

    @classmethod
    def load(cls, path: Path):
        source = path.read_bytes()
        if len(source) > 512 * 1024:
            raise ValueError("Starter Team strategy cannot exceed 512 KiB")
        text = source.decode("utf-8-sig")
        if binding_names(text):
            raise ValueError("Starter Team Playtest currently supports nodes declared in the strategy file")
        projection = inspect_source(text)
        if projection["diagnostics"]:
            raise ValueError("; ".join(projection["diagnostics"]))
        if [graph["id"] for graph in projection["graphs"]] != [GRAPH] or "standardDigest" in projection:
            raise ValueError(f"Playtest requires a single {GRAPH} graph with in-file nodes")
        graph = projection["graphs"][0]
        if {pin["id"] for pin in graph["nodes"][0]["outputs"] if pin["id"] != "next"} != set(_INPUTS):
            raise ValueError(f"{GRAPH} inputs must match the Starter Team seat contract")
        tree = ast.parse(text, filename=str(path))
        entry = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == GRAPH)
        _InstrumentGraph().visit(entry)
        module = ModuleType("_efc_playtest_strategy")
        module.__file__ = str(path)
        module.__dict__.update(_efc_branch=_branch, _efc_return=_return)
        exec(compile(ast.fix_missing_locations(tree), str(path), "exec", dont_inherit=True), vars(module))
        function = getattr(module, GRAPH)
        # Exercise all normal entry paths before the factory or reload uses the candidate.
        for sample in ({}, {"ball_known": False}, {"ball_known": False, "invited": True},
                       {"leading": False, "invited": True}, {"leading": False, "keeper": True},
                       {"leading": False, "forward": False}, {"leading": False}, {"visible": False},
                       {"keeper": True}, {"own_box": True}, {"goal_distance": 30.0},
                       {"lane": 0.0}, {"carrying": True}):
            _check_plan(function(**(_INPUTS | sample)))
        return cls(path, br.trace_record(source, [], None)["sourceHash"], function)

    def evaluate(self, inputs):
        with br.trace() as events:
            token = _EVENTS.set(events)
            try:
                plan = _check_plan(self.function(**inputs))
            finally:
                _EVENTS.reset(token)
        return plan, [
            event if "values" in event else {
                "node": event["node"],
                "values": {"inputs": event["inputs"], "output": event.get("output")},
            }
            for event in events
        ]


class Playtest:
    """One match-owned policy revision and trace shared by the blue seats."""

    def __init__(self, session: Path):
        self.session = session
        manifest = read_json(session / "match.json")
        path = Path(manifest["runtimeRoot"]) / BLUEPRINT
        self.active = Strategy.load(path)
        if self.active.source_hash != manifest["sourceHash"]:
            raise ValueError("Loaded Starter Team strategy does not match the prepared build")
        self.revision = 0
        self.trace_path = session / TRACE_FILE
        self.trace_path.touch(exist_ok=False)
        self.ticks = Counter()
        self._next_check = 0.0
        self._last_request = None
        self._announce(self.active, self.revision, self.trace_path, None)

    def _announce(self, strategy, revision, trace_path, request_id):
        atomic_json(self.session / ACTIVE_FILE, {
            "schema": ACTIVE_SCHEMA, "revision": revision, "requestId": request_id,
            "sourceHash": strategy.source_hash, "sourcePath": str(strategy.path),
            "tracePath": str(trace_path),
        })

    def reload_if_requested(self):
        now = monotonic()
        if now < self._next_check:
            return False
        self._next_check = now + 0.1
        try:
            request = read_json(self.session / REQUEST_FILE)
        except FileNotFoundError:
            return False
        except (OSError, ValueError):
            _LOG.warning("Could not read Starter Team reload request", exc_info=True)
            return False
        req = request.get("requestId")
        if not isinstance(req, str) or self._last_request == req:
            return False
        self._last_request = req
        response = {"requestId": req, "ok": False}
        try:
            if UUID(req).hex != req:
                raise ValueError("Invalid strategy reload request")
            expires_at = request.get("expiresAt")
            if type(expires_at) not in (float, int) or not time() < expires_at <= time() + 8:
                raise ValueError("Strategy reload request expired")
            candidate = Strategy.load(self.session / "revisions" / f"{req}.py")
            if candidate.source_hash != request.get("sourceHash"):
                raise ValueError("Staged strategy changed after build")
            if time() >= expires_at or read_json(self.session / REQUEST_FILE) != request:
                raise ValueError("Strategy reload request expired or was superseded")
            revision = self.revision + 1
            trace_path = self.session / f"trace-r{revision}.jsonl"
            trace_path.touch(exist_ok=False)
            self._announce(candidate, revision, trace_path, req)
        except Exception as exc:
            response["error"] = f"{type(exc).__name__}: {exc}"
        else:
            self.active, self.revision, self.trace_path = candidate, revision, trace_path
            response.update(ok=True, revision=revision)
        try:
            atomic_json(self.session / RESPONSE_FILE, response)
        except OSError:
            _LOG.exception("Could not acknowledge Starter Team strategy reload")
        return response["ok"]

    def write(self, seat, strategy, events, observation, plan, intent, command):
        assert strategy is self.active
        record = {
            "sourceHash": strategy.source_hash, "graph": GRAPH,
            "tick": self.ticks[seat], "player": seat, "events": events,
            "result": {
                "simTime": observation.sim_time, "generation": observation.match.generation,
                "plan": plan, "intent": intent,
                "command": ({"skill": command.skill, "seq": command.seq, "params": dict(command.params)}
                            if command is not None else None),
            },
        }
        self.ticks[seat] += 1
        try:
            with self.trace_path.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps(record, allow_nan=False, separators=(",", ":")) + "\n")
        except (OSError, ValueError):
            _LOG.exception("Could not record Starter Team decision for %s", seat)


_sessions: dict[Path, Playtest] = {}


def for_seat(team_id: int) -> Playtest | None:
    path = os.environ.get("EFC_PLAYTEST_SESSION")
    if not path or team_id != 1:
        return None
    session = Path(path).resolve(strict=True)
    if session not in _sessions:
        _sessions[session] = Playtest(session)
    return _sessions[session]


def poll_reload() -> bool:
    """Apply one approved revision between control decisions, including while paused."""
    session = for_seat(1)
    return bool(session and session.reload_if_requested())
