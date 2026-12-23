"""Independent fixtures only: optional upstream files are parsed, never imported."""

from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from types import FunctionType, SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from adapters.booster import edit_source, inspect_source
from adapters.booster.trace import AttackTrace


PLAYER = """from .param import *
class Player:
    def attack(self, kick_target=None):
        ctx = self.context
        pose = self.pose
        ball = ctx.ball if ctx is not None else None
        if ctx is None or ball is None or pose is None:
            self.stop()
            return
        if kick_target is None:
            kick_target = opponent_goal(ctx)
        d = dist(pose.x, pose.y, ball.x, ball.y)
        self._kicking = d <= (KICK_EXIT_M if self._kicking else KICK_ENTER_M)
        if self._kicking:
            kick_plan = self.plan_kick()
            if kick_plan is None:
                self.stop()
                return
            kick_direction, kick_power = kick_plan
            self.kick(kick_direction, kick_power)
        else:
            self.release_kick()
            self.walk_to(
                _behind_ball(ball.x, ball.y, kick_target, CHASE_BEHIND_M)
            )
"""
PARAM = "KICK_ENTER_M = 1.0  # 进入\r\nKICK_EXIT_M = 1.5\r\nCHASE_BEHIND_M = 0.25\r\n"
EDIT = dict(op="param", graph="Player.attack", node="hysteresis", param="KICK_ENTER_M", value=1.2)


class SourceTest(unittest.TestCase):
    def check_graph(self, player, param):
        result = inspect_source(player, param)
        graph, = result["graphs"]
        self.assertEqual(result["entry"], graph["id"])
        nodes = {n["id"]: n for n in graph["nodes"]}
        self.assertIn("def attack(", player.splitlines()[nodes["entry"]["line"] - 1])
        self.assertIn("self.kick(", player.splitlines()[nodes["kick"]["line"] - 1])
        self.assertNotEqual(nodes["stopNoPlan"]["line"], nodes["stopMissing"]["line"])
        for src, out, dst, inp in graph["links"]:
            a, = [p for p in nodes[src]["outputs"] if p["id"] == out]
            b, = [p for p in nodes[dst]["inputs"] if p["id"] == inp]
            self.assertEqual(a["type"], b["type"])
        params = [p for n in nodes.values() for p in n["params"]]
        self.assertEqual({p["id"] for p in params}, {"KICK_ENTER_M", "KICK_EXIT_M", "CHASE_BEHIND_M"})
        for p in params:
            self.assertIn(p["id"], param.splitlines()[p["line"] - 1])

    def test_graph_and_lossless_edit(self):
        self.check_graph("\n" + PLAYER, PARAM)
        self.assertEqual(edit_source(PLAYER, PARAM, EDIT), PARAM.replace("1.0", "1.2"))
        for key, node, old, new in (("KICK_EXIT_M", "hysteresis", "1.5", 2),
                                    ("CHASE_BEHIND_M", "chase", "0.25", 0)):
            result = edit_source(PLAYER, PARAM, dict(EDIT, node=node, param=key, value=new))
            self.assertEqual(result, PARAM.replace(old, str(new)))

    def test_reject_drift_and_invalid_edits(self):
        for extra in ("KICK_ENTER_M = 1.0", "Player.attack = lambda self: None",
                      "    attack = lambda self: None", "from .x import *"):
            with self.assertRaises(ValueError):
                edit_source(PLAYER + extra + "\n", PARAM, EDIT)
        for before, after in (("<=", "<"), ("self.stop()", "self.release_kick()"),
                              ("self.plan_kick()", "None"), ("from .param", "from .other")):
            with self.subTest(before=before), self.assertRaises(ValueError):
                edit_source(PLAYER.replace(before, after), PARAM, EDIT)
        for param in (PARAM.replace("1.0", "1 / 2"), PARAM.replace("0.25", str(2**53)),
                      PARAM + "KICK_ENTER_M += 1\n", PARAM * 2,
                      PARAM + "from .x import other as KICK_ENTER_M\n", PARAM + "from .x import *\n"):
            with self.assertRaises(ValueError):
                inspect_source(PLAYER, param)
        for changes in (dict(graph="other"), dict(node="kick"), dict(op="insert"),
                        *[dict(value=v) for v in [None, -1, 0, 1.5, 2, True, "1", float("nan"), float("inf")]]):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                edit_source(PLAYER, PARAM, dict(EDIT, **changes))

    @unittest.skipUnless(os.environ.get("BOOSTER_3V3_ROOT"), "optional official source checkout")
    def test_official_static(self):
        root = Path(os.environ["BOOSTER_3V3_ROOT"]) / "src"
        player, param = [(root / name).read_text(encoding="utf-8") for name in ("player.py", "param.py")]
        self.check_graph(player, param)
        self.check_graph(player, edit_source(player, param, EDIT))


def stub_player():
    # Load only the synthetic fixture's function; no SDK, package or simulator imports.
    module = compile(PLAYER, "<synthetic>", "exec", dont_inherit=True)
    cls, = [c for c in module.co_consts if getattr(c, "co_name", None) == "Player"]
    code, = [c for c in cls.co_consts if getattr(c, "co_name", None) == "attack"]
    namespace = dict(KICK_ENTER_M=1., KICK_EXIT_M=1.5, CHASE_BEHIND_M=.25,
                     dist=lambda x, y, bx, by: bx - x, opponent_goal=lambda ctx: (5, 0),
                     _behind_ball=lambda x, y, target, offset: (x - offset, y))

    class Stub:
        attack = FunctionType(code, namespace, argdefs=(None,))
        pose = SimpleNamespace(x=0, y=0)
        _kicking = False
        plan = (0.3, 4.5)

        def __init__(self, number):
            self.id = number
            self.context = SimpleNamespace(ball=SimpleNamespace(x=.8, y=0))
            self.commands = []

        def plan_kick(self):
            return self.plan

        def stop(self):
            self.commands.append("stop")

        def kick(self, direction, power):
            self.commands.append(("kick", direction, power))

        def release_kick(self):
            self.commands.append("release")

        def walk_to(self, target):
            self.commands.append(("walk", target))

    return Stub


class TraceTest(unittest.TestCase):
    def test_debugger_callback_without_monitoring(self):
        cls = stub_player()
        probe = AttackTrace(cls, PLAYER, PARAM)
        probe.tick = 6
        a = cls(42)
        target = [5, 1]
        a.plan = [0.25, 3]
        previous = sys.gettrace()
        try:
            # Only the isolated test harness installs a trace callback.
            sys.settrace(probe.observe)
            a.attack(target)
            target[1] = 9
            a.plan[0] = 7
            a.plan = ("bad plan",)
            with self.assertRaises(ValueError):
                a.attack()
        finally:
            sys.settrace(previous)
        record, = probe.records
        self.assertEqual(record["player"], 42)
        self.assertEqual(record["events"][0]["values"]["kick_target"], (5, 1))
        self.assertEqual(record["events"][-2]["values"]["kick_plan"], (0.25, 3))
        self.assertEqual(record["events"][-1]["node"], "kick")
        self.assertEqual(probe.dropped, 1)

    @unittest.skipUnless(hasattr(sys, "monitoring"), "requires CPython 3.12+")
    def test_observed_per_player_and_detach(self):
        cls = stub_player()
        a, b = cls(1), cls(2)
        original = cls.attack
        with AttackTrace(cls, PLAYER, PARAM) as probe:
            probe.tick = 11
            a.attack()
            b.context.ball.x = 1.2
            b.attack((3, 1))
            probe.tick = 12
            a.context.ball.x = 1.2
            a.plan = None
            a.attack()
            b.context = None
            b.attack()
        a.attack()
        self.assertIs(cls.attack, original)
        self.assertEqual(a.commands, [("kick", .3, 4.5), "stop", "stop"])
        self.assertEqual(b.commands, ["release", ("walk", (.95, 0)), "stop"])
        records = json.loads(json.dumps(list(probe.records), allow_nan=False))
        self.assertEqual([(r["tick"], r["player"]) for r in records], [(11, 1), (11, 2), (12, 1), (12, 2)])
        self.assertEqual(records[0]["sourceHash"], sha256((PLAYER + "\0" + PARAM).encode()).hexdigest())
        paths = [[e["node"] for e in r["events"]] for r in records]
        common = ["entry", "valid", "target", "distance", "hysteresis"]
        self.assertEqual(paths, [common + ["plan", "kick"], common + ["release", "chase"],
                                 common + ["plan", "stopNoPlan"], ["entry", "valid", "stopMissing"]])
        self.assertEqual(records[0]["events"][-1]["values"], {"kick_direction": .3, "kick_power": 4.5})
        self.assertEqual(records[2]["events"][4]["values"], {"d": 1.2, "was_kicking": True, "kicking": True})
        self.assertEqual(probe.dropped, 0)

    @unittest.skipUnless(hasattr(sys, "monitoring"), "requires CPython 3.12+")
    def test_bounded_and_stale_snapshots(self):
        cls = stub_player()
        for player, param in [("\n" + PLAYER, PARAM), (PLAYER, PARAM.replace("1.0", ".9"))]:
            with self.assertRaises(ValueError):
                AttackTrace(cls, player, param)
        with AttackTrace(cls, PLAYER, PARAM, capacity=1) as probe:
            probe.tick = 5
            cls(1).attack()
            cls(2).attack()
        self.assertEqual([r["player"] for r in probe.records], [2])
        self.assertEqual(probe.dropped, 1)


if __name__ == "__main__":
    unittest.main()
