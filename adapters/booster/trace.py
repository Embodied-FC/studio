"""Opt-in simulator debugger probe; never imported by the source inspector."""

from collections import deque
from hashlib import sha256
import sys
from types import CodeType

from . import GRAPH, _attack_locations, _only, _parameters


def _child(code, name):
    return _only([c for c in code.co_consts if isinstance(c, CodeType) and c.co_name == name], name)


def _snapshot(pair):
    return tuple(pair) if isinstance(pair, list) else pair


class AttackTrace:
    """Record completed attack invocations on one simulator strategy thread.

    The host sets tick before dispatch and consumes records after detaching.
    No imports of the strategy, global trace hook, or changes to Player methods.
    """

    def __init__(self, player_class, player_text, param_text, capacity=4096):
        if not isinstance(capacity, int) or capacity < 1:
            raise ValueError("capacity must be positive")
        locations = _attack_locations(player_text)
        attack = player_class.attack
        self._code = attack.__code__
        # Compile only to compare the loaded function against the supplied snapshot.
        module = compile(player_text, self._code.co_filename, "exec", dont_inherit=True)
        if _child(_child(module, "Player"), "attack") != self._code:
            raise ValueError("Loaded Player.attack does not match player.py")
        for name, constant in _parameters(param_text).items():
            if attack.__globals__.get(name) != constant.value:
                raise ValueError(f"Loaded {name} does not match param.py")
        self._hash = sha256((player_text + "\0" + param_text).encode("utf-8")).hexdigest()
        self._lines = {line: name for name, line in locations.items() if name != "entry"}
        if len(self._lines) != len(locations) - 1:
            raise ValueError("Tracing requires separate source lines for each decision")
        self._tool = None
        self._pending = None
        self.tick = None
        self.records = deque(maxlen=capacity)
        self.dropped = 0

    def __enter__(self):
        if not hasattr(sys, "monitoring"):
            raise RuntimeError("Use an existing debugger's observe callback on Python < 3.12")
        m = sys.monitoring
        if self._tool is not None:
            raise RuntimeError("AttackTrace is already active")
        tool = next((n for n in (3, 4) if m.get_tool(n) is None), None)
        if tool is None:
            raise RuntimeError("No free monitoring tool for AttackTrace")
        m.use_tool_id(tool, "EFC Studio: Player.attack")
        self._tool = tool
        try:
            m.register_callback(tool, m.events.PY_START, self._start)
            m.register_callback(tool, m.events.LINE, self._line)
            m.register_callback(tool, m.events.PY_RETURN, self._finish)
            m.set_local_events(tool, self._code, m.events.PY_START | m.events.LINE | m.events.PY_RETURN)
        except BaseException:
            self.close()
            raise
        return self

    def close(self):
        if self._tool is None:
            return
        m = sys.monitoring
        m.set_local_events(self._tool, self._code, 0)
        for event in (m.events.PY_START, m.events.LINE, m.events.PY_RETURN):
            m.register_callback(self._tool, event, None)
        m.free_tool_id(self._tool)
        self._tool = self._pending = None

    def __exit__(self, *exc):
        self.close()

    def observe(self, frame, event, arg):
        """Receive Python frame events from a host debugger instead of sys.monitoring."""
        if frame.f_code is not self._code:
            return
        if event == "call":
            self._begin(frame)
        elif event == "line":
            self._visit(frame, frame.f_lineno)
        elif event == "exception":
            self._pending = None
            self.dropped += 1
        elif event == "return":
            self._end(frame)
        return self.observe

    def _start(self, code, offset):
        self._begin(sys._getframe(1))

    def _line(self, code, line):
        self._visit(sys._getframe(1), line)

    def _finish(self, code, offset, result):
        self._end(sys._getframe(1))

    def _begin(self, frame):
        if self._pending is not None:
            self.dropped += 1  # A previous call did not return normally.
        self._pending = None
        if type(self.tick) is not int:
            self.dropped += 1
            return
        local = frame.f_locals
        record = dict(graph=GRAPH, player=local["self"].id, tick=self.tick, sourceHash=self._hash,
                      events=[dict(node="entry", values={"kick_target": _snapshot(local["kick_target"])})])
        self._pending = id(frame), record

    def _visit(self, frame, line):
        key = self._lines.get(line)
        if self._pending is None or key is None:
            return
        frame_id, record = self._pending
        if frame_id != id(frame):
            return
        local = frame.f_locals
        events = record["events"]
        values = {}
        if key == "valid":
            values = {k: local[k] is not None for k in ("ctx", "pose", "ball")}
        elif key == "distance":
            events[-1]["values"]["kick_target"] = _snapshot(local["kick_target"])
        elif key == "hysteresis":
            events[-1]["values"]["d"] = local["d"]
            values = {"d": local["d"], "was_kicking": local["self"]._kicking}
        elif key == "decision":
            events[-1]["values"]["kicking"] = local["self"]._kicking
            return
        elif key == "planned":
            events[-1]["values"]["kick_plan"] = _snapshot(local["kick_plan"])
            return
        elif key == "kick":
            values = {k: local[k] for k in ("kick_direction", "kick_power")}
        elif key == "chase":
            values = {"kick_target": _snapshot(local["kick_target"])}
        # CPython can revisit the call line after evaluating a multiline argument.
        if events[-1]["node"] != key:
            events.append(dict(node=key, values=values))

    def _end(self, frame):
        if self._pending is None or self._pending[0] != id(frame):
            return
        if len(self.records) == self.records.maxlen:
            self.dropped += 1
        self.records.append(self._pending[1])
        self._pending = None
