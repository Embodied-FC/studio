import unittest

from brain.source import edit_source, inspect_source


SOURCE = """import brain as br

seen = []

@br.node(role="command")
def record(name: str, enabled: bool, *, scale: float = 1.0) -> None:
    seen.append((name, enabled, scale))

@br.node(role="inference")
def infer(value: float, gain: float, enabled: bool) -> float:
    return value * gain if enabled else value

@br.decision_graph
def child(value: float) -> float:
    return value

@br.decision_graph
def main(value: float, flag: bool) -> float:
    return value

@br.decision_graph
def ancestor(value: float, flag: bool) -> float:
    return main(value, flag)
"""


class CallEditing(unittest.TestCase):
    def nodes(self, text, graph="main", **catalog):
        model = inspect_source(text, **catalog)
        self.assertEqual(model["diagnostics"], [])
        return next(g["nodes"] for g in model["graphs"] if g["id"] == graph)

    def node(self, text, *, kind=None, target=None, graph="main", **catalog):
        return next(n for n in self.nodes(text, graph, **catalog)
                    if (kind is None or n["kind"] == kind)
                    and (target is None or n.get("function") == target))

    def place(self, text, target, args, port=None):
        node = self.node(text, kind="Return")
        return edit_source(text, dict(op="place", graph="main", node=node["id"],
                                      target=target, args=args, port=port))

    def delete(self, text, target, **catalog):
        node = self.node(text, target=target, **catalog)
        self.assertTrue(node.get("deletable"))
        return edit_source(text, dict(op="delete", graph="main", node=node["id"]), **catalog)

    def test_place_void_command_with_mixed_arguments_and_delete_it(self):
        args = {"name": {"value": "observe"}, "enabled": {"variable": "flag"}}
        changed = self.place(SOURCE, "record", args)
        self.assertIn("    record(name='observe', enabled=flag)\n", changed)
        node = self.node(changed, target="record")
        self.assertEqual(node["role"], "command")
        self.assertEqual([p["id"] for p in node["outputs"]], ["next"])

        namespace = {}
        exec(changed, namespace)
        self.assertEqual(namespace["main"](4.0, False), 4.0)
        self.assertEqual(namespace["seen"], [("observe", False, 1.0)])
        self.assertEqual(self.delete(changed, "record"), SOURCE)
        with self.assertRaisesRegex(ValueError, "incompatible"):
            self.place(SOURCE, "record", args, port="value")

    def test_place_inference_with_required_inputs_and_connect_its_output(self):
        args = {"value": {"variable": "value"}, "gain": {"value": 2.5},
                "enabled": {"variable": "flag"}}
        changed = self.place(SOURCE, "infer", args, port="value")
        namespace = {}
        exec(changed, namespace)
        self.assertEqual(namespace["main"](4.0, True), 10.0)
        self.assertEqual(namespace["main"](4.0, False), 4.0)
        self.assertEqual(self.node(changed, target="infer")["role"], "inference")
        self.assertEqual(self.delete(changed, "infer"), SOURCE)

        standalone = self.place(SOURCE, "infer", args)
        self.assertIn("    return value\n", standalone)
        self.assertEqual(self.delete(standalone, "infer"), SOURCE)
        for bad, expected in (
            ({"value": {"variable": "value"}}, "Missing argument gain"),
            ({**args, "gain": {"variable": "flag"}}, "incompatible"),
            ({**args, "enabled": {"value": "false"}}, "Expected bool"),
            ({**args, "extra": {"value": 2}}, "Unknown call arguments"),
        ):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, expected):
                self.place(SOURCE, "infer", bad)

    def test_subgraph_placement_prevents_direct_and_indirect_recursion(self):
        site = self.node(SOURCE, kind="Return")
        self.assertIn("child", site["placement"]["targets"])
        for target in ("main", "ancestor"):
            with self.subTest(target=target):
                self.assertNotIn(target, site["placement"]["targets"])
                with self.assertRaisesRegex(ValueError, "not available"):
                    self.place(SOURCE, target, {})
        changed = self.place(SOURCE, "child", {"value": {"value": 2.0}}, port="value")
        self.assertEqual(self.node(changed, target="child")["kind"], "Graph")
        changed = self.delete(changed, "child")
        self.assertIn("def child(value: float)", changed)
        self.assertIn("def main(value: float, flag: bool) -> float:\n    return 2.0", changed)

    def test_delete_sole_void_call_keeps_suite_valid(self):
        prefix = SOURCE.split("@br.decision_graph", 1)[0]
        for suite, expected in (
            ('    """Record the input."""\n    record("tick", flag)  # keep\n',
             '    """Record the input."""\n    return  # keep\n'),
            ('    if flag:\n        record("tick", flag)  # keep\n',
             '    if flag:\n        pass  # keep\n'),
        ):
            with self.subTest(suite=suite):
                header = prefix + "@br.decision_graph\ndef main(flag: bool) -> None:\n"
                self.assertEqual(self.delete(header + suite, "record"), header + expected)

    def test_delete_prunes_only_the_unreferenced_import(self):
        text = """import brain as br
from brain.std import clamp, weighted_sum  # numeric helpers

@br.decision_graph
def main(value: float) -> float:
    limited = clamp(value)
    return weighted_sum(limited, limited)
"""
        changed = self.delete(text, "clamp")
        self.assertIn("from brain.std import weighted_sum  # numeric helpers\n", changed)
        self.assertIn("    return weighted_sum(value, value)\n", changed)
        uses_elsewhere = '@br.node\ndef elsewhere(value: float) -> float:\n    return clamp(value)\n'
        self.assertIn("import clamp, weighted_sum", self.delete(text + uses_elsewhere, "clamp"))

        for names in (
            "    clamp  # comma may begin the next line\n    , weighted_sum,\n",
            "    weighted_sum  # comma may begin the next line\n    , clamp\n    ,\n",
        ):
            with self.subTest(import_names=names):
                grouped = text.replace("import clamp, weighted_sum", f"import (\n{names})")
                changed = self.delete(grouped, "clamp")
                self.assertNotIn("clamp", changed)
                self.assertIn("weighted_sum", changed)
                self.assertIn("# comma may begin the next line", changed)
                self.nodes(changed)

    def test_place_shared_call_and_drop_its_import_on_delete(self):
        text = "import brain as br\r\n\r\n@br.decision_graph\r\n" \
               "def main(value: float) -> float:\r\n    return value  # original\r\n"
        site = self.node(text, kind="Return")
        changed = edit_source(text, dict(op="place", graph="main", node=site["id"],
                                         target="clamp", port="value",
                                         args={"value": {"variable": "value"}}))
        self.assertIn("\r\nfrom brain.std import clamp\r\n", changed)
        self.assertEqual(self.delete(changed, "clamp"), text)


if __name__ == "__main__":
    unittest.main()
