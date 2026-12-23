"""Graph declaration edits preserve source and remain executable."""

import unittest

from brain.native import compile_source
from brain.source import edit_source, inspect_source


def execute(text):
    namespace = {"__name__": "signature_fixture"}
    exec(compile(text, "<signature-fixture>", "exec"), namespace)
    return namespace


class GraphSignatures(unittest.TestCase):
    def test_rename_preserves_normalized_parameter(self):
        text = "import brain as br\n@br.decision_graph\ndef run\u212a(\u212a: str = 'old') -> str:\n    return 'Idle'\n"
        changed = edit_source(text, {
            "op": "graph_signature", "graph": "runK", "name": "choose",
            "inputs": [{"name": "K", "original": "K", "type": "str", "default": "old"}],
        })
        self.assertEqual(changed, text.replace("run\u212a", "choose"))

    def signature(self, text, name):
        project = inspect_source(text)
        self.assertEqual(project["diagnostics"], [])
        return next(graph["signature"] for graph in project["graphs"] if graph["id"] == name)

    def test_add_and_delete_graph(self):
        original = '"""Existing module."""\n# Keep the header.\n'
        added = edit_source(original, {
            "op": "graph_add", "name": "choose", "kind": "Decision",
            "pilot": True, "output": "str", "returnValue": "Chase",
        })
        self.assertTrue(added.startswith(original))
        self.assertEqual(self.signature(added, "choose"), {
            "name": "choose", "kind": "Decision", "pilot": True, "inputs": [], "output": "str",
        })
        self.assertEqual(execute(added)["choose"](), "Chase")
        added = added.replace("return 'Chase'", "return 'Chase'  # Preserve this note.")
        deleted = edit_source(added, {"op": "graph_delete", "graph": "choose"})
        self.assertTrue(deleted.startswith(original))
        self.assertIn("# Preserve this note.", deleted)
        self.assertEqual(inspect_source(deleted)["graphs"], [])
        self.assertNotIn("choose", execute(deleted))

    def test_return_type_change_replaces_identity_return(self):
        original = (
            "import brain as br\n"
            "@br.decision_graph\n"
            "def choose(action: bool) -> bool:\n"
            "    return action  # Keep this note.\n"
        )
        with self.assertRaisesRegex(ValueError, "expected str, found bool"):
            edit_source(original, {"op": "graph_signature", "graph": "choose", "output": "str"})
        changed = edit_source(original, {
            "op": "graph_signature", "graph": "choose", "output": "str",
            "pilot": True, "returnValue": "Shoot", "inputs": [],
        })
        self.assertEqual(changed, (
            "import brain as br\n"
            "@br.decision_graph(pilot=True)\n"
            "def choose() -> str:\n"
            "    return 'Shoot'  # Keep this note.\n"
        ))
        self.assertEqual(execute(changed)["choose"](), "Shoot")

    def test_rename_preserves_source_and_rewrites_keyword_callers(self):
        original = (
            "import brain as br\r\n"
            "@br.decision_graph(params={'radius': br.param(min=0, max=10)})\r\n"
            "def radius_check(radius: float = 0x1) -> float:\r\n"
            "    return radius  # Keep the value.\r\n"
            "\r\n"
            "@br.behavior_graph\r\n"
            "def run() -> float:\r\n"
            "    return radius_check(radius=3)\r\n"
        )
        changed = edit_source(original, {
            "op": "graph_signature", "graph": "radius_check", "name": "check_range",
            "kind": "Skill", "inputs": [
                {"original": "radius", "name": "limit", "type": "float", "default": 1},
                {"name": "visible", "type": "bool", "default": False},
            ],
        })
        self.assertEqual(changed, (
            "import brain as br\r\n"
            "@br.skill_graph(params={'limit': br.param(min=0, max=10)})\r\n"
            "def check_range(limit: float = 0x1, *, visible: bool = False) -> float:\r\n"
            "    return limit  # Keep the value.\r\n"
            "\r\n"
            "@br.behavior_graph\r\n"
            "def run() -> float:\r\n"
            "    return check_range(limit=3)\r\n"
        ))
        self.assertEqual(self.signature(changed, "check_range")["inputs"], [
            {"name": "limit", "type": "float", "default": 1},
            {"name": "visible", "type": "bool", "default": False},
        ])
        self.assertEqual(execute(changed)["run"](), 3)
        with self.assertRaisesRegex(ValueError, "still connected"):
            edit_source(changed, {"op": "graph_signature", "graph": "check_range", "inputs": []})
        with self.assertRaisesRegex(ValueError, "still referenced"):
            edit_source(changed, {"op": "graph_delete", "graph": "check_range"})

    def test_removing_default_and_unused_keyword_only_input(self):
        original = (
            "from brain import decision_graph as graph\r\n"
            "@graph\r\n"
            "def run(value: int = 2, *, unused: str = 'old',) -> int:\r\n"
            "    return value\r\n"
        )
        changed = edit_source(original, {
            "op": "graph_signature", "graph": "run", "inputs": [
                {"original": "value", "name": "value", "type": "int"},
                {"name": "added", "type": "str", "default": "new"},
            ],
        })
        self.assertEqual(self.signature(changed, "run")["inputs"], [
            {"name": "value", "type": "int"},
            {"name": "added", "type": "str", "default": "new"},
        ])
        self.assertEqual(execute(changed)["run"](3, added="custom"), 3)

    def test_kind_change_does_not_use_decorator_imported_later(self):
        original = (
            "from brain import decision_graph\n"
            "@decision_graph\n"
            "def run() -> str:\n"
            "    return 'idle'\n"
            "\n"
            "from brain import skill_graph\n"
        )
        changed = edit_source(original, {
            "op": "graph_signature", "graph": "run", "kind": "Skill",
        })
        self.assertEqual(self.signature(changed, "run")["kind"], "Skill")
        self.assertEqual(execute(changed)["run"](), "idle")

    def test_signature_edits_target_brain_alias_inside_decorator_stack(self):
        original = (
            "from brain import decision_graph as choose_graph\n"
            "def wrapper(**options):\n"
            "    return lambda func: func\n"
            "\n"
            "@wrapper(params={'option': {}})\n"
            "@choose_graph(params={'action': {'label': 'Action'}})\n"
            "@wrapper()\n"
            "def run(action: str = 'Idle') -> str:\n"
            "    return action\n"
        )
        changed = edit_source(original, {
            "op": "graph_signature", "graph": "run", "kind": "Skill", "pilot": True,
            "inputs": [{"original": "action", "name": "choice", "type": "str", "default": "Idle"}],
        })
        self.assertEqual(changed, original.replace(
            "@wrapper(params={'option': {}})\n@choose_graph(params={'action': {'label': 'Action'}})",
            "import brain as _brain_studio\n\n"
            "@wrapper(params={'option': {}})\n"
            "@_brain_studio.skill_graph(pilot=True, params={'choice': {'label': 'Action'}})",
        ).replace("run(action:", "run(choice:").replace("return action", "return choice"))
        self.assertTrue(self.signature(changed, "run")["pilot"])
        self.assertEqual(execute(changed)["run"](choice="Chase"), "Chase")
        with self.assertRaisesRegex(ValueError, "additional decorators are unsupported"):
            compile_source(changed)

    def test_delete_stacked_graph_removes_complete_declaration_and_keeps_comments(self):
        prefix = (
            "import brain as br\n"
            "def identity(func):\n"
            "    return func\n"
            "\n"
        )
        original = prefix + (
            "@(  # Keep the wrapper note.\n"
            "    identity\n"
            ")\n"
            "@br.decision_graph\n"
            "def run() -> str:\n"
            "    return 'Idle'  # Keep the body note.\n"
            "\n"
            "value = 3\n"
        )
        self.assertEqual(execute(original)["run"](), "Idle")
        with self.assertRaisesRegex(ValueError, "still referenced"):
            edit_source(original + "saved = run\n", {"op": "graph_delete", "graph": "run"})
        changed = edit_source(original, {"op": "graph_delete", "graph": "run"})
        self.assertEqual(changed, prefix + "# Keep the wrapper note.\n    # Keep the body note.\n\nvalue = 3\n")
        self.assertEqual(inspect_source(changed)["graphs"], [])
        self.assertNotIn("run", execute(changed))

    def test_two_brain_decorators_are_rejected(self):
        original = (
            "import brain as br\n"
            "from brain import skill_graph as skill\n"
            "@skill\n"
            "@br.decision_graph\n"
            "def run() -> str:\n"
            "    return 'Idle'\n"
        )
        with self.assertRaisesRegex(ValueError, "expected one Brain decorator"):
            edit_source(original, {"op": "graph_delete", "graph": "run"})

    def test_nodes_reject_additional_decorators(self):
        original = (
            "import brain as br\n"
            "@unknown\n"
            "@br.node\n"
            "def run() -> str:\n"
            "    return 'Idle'\n"
        )
        self.assertIn("Brain nodes do not support additional decorators",
                      str(inspect_source(original)["diagnostics"]))
