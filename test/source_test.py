"""Static projections and real execution of the bundled, trusted sample."""

from hashlib import sha256
import inspect
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest

import brain as br
from brain.source import binding_names, edit_source, inspect_source


EXAMPLE = Path(__file__).resolve().parents[1] / "vscode/examples/python-source/striker.py"
SOURCE = EXAMPLE.read_text(encoding="utf-8")


def project(text):
    model = inspect_source(text)
    if model["diagnostics"]:
        raise AssertionError(model["diagnostics"])
    return {g["id"]: g for g in model["graphs"]}


def call(graph, name):
    return next(n for n in graph["nodes"] if n.get("function") == name)


def invoke(text, *args):
    namespace = {"__name__": "fixture"}
    exec(compile(text, str(EXAMPLE), "exec"), namespace)
    return namespace["striker"](*args)


class PythonSource(unittest.TestCase):
    def setUp(self):
        self.graphs = project(SOURCE)
        self.choice = call(self.graphs["choose_action"], "in_range")
        self.site = {"graph": "choose_action", "node": self.choice["id"]}

    def test_projection_matches_trace_and_pins(self):
        self.assertEqual(set(g["kind"] for g in self.graphs.values()), {"Behavior", "Decision", "Skill"})
        self.assertEqual(inspect_source(SOURCE)["entry"], "striker")
        for graph in self.graphs.values():
            nodes = {n["id"]: n for n in graph["nodes"]}
            for src, output, dst, port in graph["links"]:
                left = next(p for p in nodes[src]["outputs"] if p["id"] == output)
                right = next(p for p in nodes[dst]["inputs"] if p["id"] == port)
                self.assertEqual(left["type"], right["type"])
        striker = runpy.run_path(str(EXAMPLE))["striker"]
        self.assertEqual(list(inspect.signature(striker).parameters), ["ball_x", "ball_y", "visible"])
        with br.trace() as events:
            self.assertEqual(striker(1.2, 0.2, True), "Chase")
        json.dumps(events, allow_nan=False)
        self.assertEqual(events[0]["output"], "Chase")
        self.assertEqual({e["graph"] for e in events}, set(self.graphs))
        for event in events:
            graph = self.graphs[event["graph"]]
            self.assertIn(event["node"], {n["id"] for n in graph["nodes"]})
        check = next(e for e in events if e["function"] == "in_range")
        self.assertEqual(check["inputs"]["radius"], 0.65)
        self.assertFalse(check["output"])
        with br.trace() as other:
            self.assertEqual(striker(1.2, 0.2, False), "Search")
        self.assertNotIn("choose_action", {e["graph"] for e in other})
        self.assertEqual(striker(0.1, 0.1, True), "Shoot")

    def test_inspection_never_executes_module_or_decorators(self):
        text = "raise RuntimeError('untrusted code')\nimport missing_dependency\n" + SOURCE
        self.assertEqual(set(project(text)), set(self.graphs))
        dynamic = text.replace("min=0.1", "min=run_user_code()")
        self.assertTrue(inspect_source(dynamic)["diagnostics"])

    def test_shared_catalog_edits_import_with_definition_and_call_lines(self):
        text = ("# coding: utf-8\n\"\"\"A graph.\"\"\"\nfrom __future__ import annotations\n"
                + SOURCE).replace("\n", "\r\n")
        extra = "\n".join([
            "raise AssertionError('inspection executed a shared module')",
            "import brain as br",
            "@br.node",
            "def near(distance: float, radius: float) -> bool:",
            "    return distance <= radius",
            "",
            "@br.node",
            "def tune(distance: float) -> float:",
            "    return distance",
        ])
        modules = {"node.helpers": extra, "node.unfinished": "(", "node.utility": "x = 1"}
        model = inspect_source(text, project_nodes=modules)
        self.assertEqual(model["diagnostics"], [])
        catalog = {item["id"]: item for item in model["catalog"]}
        self.assertEqual(catalog["near"]["binding"], "node.helpers")
        self.assertEqual(catalog["near"]["definitionLine"], 4)
        self.assertTrue(catalog["near"]["shared"])
        choice = next(graph for graph in model["graphs"] if graph["id"] == "choose_action")
        node = call(choice, "in_range")
        site = dict(graph="choose_action", node=node["id"])
        self.assertIn("near", node["replacements"])
        self.assertIn("tune", next(p["insertions"] for p in node["inputs"] if p["id"] == "distance"))
        for request, target in (
            (dict(site, op="replace", target="near"), "near"),
            (dict(site, op="insert", port="distance", target="tune"), "tune"),
        ):
            changed = edit_source(text, request, project_nodes=modules)
            self.assertIn(f"\r\nfrom node.helpers import {target}\r\n", changed)
            self.assertEqual(binding_names(changed), ["node.helpers"])
            edited = inspect_source(changed, project_nodes=modules)
            self.assertEqual(edited["diagnostics"], [])
            choice = next(graph for graph in edited["graphs"] if graph["id"] == "choose_action")
            edited_node = call(choice, target)
            self.assertEqual(edited_node["binding"], "node.helpers")
            self.assertEqual(edited_node["definitionLine"], 4 if target == "near" else 8)
            self.assertGreater(edited_node["line"], edited_node["definitionLine"])
            self.assertNotIn("shared", next(item for item in edited["catalog"] if item["id"] == target))

        ambiguous = {**modules, "node.duplicate": extra}
        with self.assertRaisesRegex(ValueError, "Incompatible replacement"):
            edit_source(text, dict(site, op="replace", target="near"), project_nodes=ambiguous)
        conflicting = text + "\r\nnear = None\r\n"
        with self.assertRaisesRegex(ValueError, "Incompatible replacement"):
            edit_source(conflicting, dict(site, op="replace", target="near"), project_nodes=modules)
        self.assertTrue(inspect_source(text, project_nodes={"node.deep.foo": extra})["diagnostics"])
        unimported_call = text.replace("in_range(distance, radius=0.65)", "near(distance, radius=0.65)")
        self.assertIn("unknown call near", inspect_source(unimported_call, project_nodes=modules)["diagnostics"][0])

    def test_tracing_freezes_mutable_inputs_and_outputs_without_copy_hooks(self):
        @br.node
        def append(values: list) -> list:
            values.append(1)
            return values

        @br.behavior_graph
        def run(values: list) -> list:
            append(values)
            return append(values)

        items = []
        with br.trace() as events:
            self.assertIs(run(items), items)
        items.clear()
        self.assertEqual([e["inputs"]["values"] for e in events], [[], [], [1]])
        self.assertEqual([e["output"] for e in events], [[1, 1], [1], [1, 1]])
        json.dumps(events, allow_nan=False)

    def test_no_insertions_between_if_and_elif(self):
        text = SOURCE.replace("    if close:", "    if close:\n        return 'Close'\n"
                              "    elif in_range(distance, radius=1.0):")
        graph = project(text)["choose_action"]
        calls = [n for n in graph["nodes"] if n.get("function") == "in_range"]
        self.assertIn("add_margin", calls[0]["inputs"][1]["insertions"])
        self.assertNotIn("insertions", calls[1]["inputs"][1])
        with self.assertRaises(ValueError):
            edit_source(text, dict(graph="choose_action", node=calls[1]["id"],
                                   op="insert", port="distance", target="add_margin"))

    def test_no_silent_rounding_at_the_webview_boundary(self):
        text = "import brain as br\n@br.node\ndef mask(v: int = 9007199254740993) -> int:\n    return v\n"
        self.assertIn("exact editor range", inspect_source(text)["diagnostics"][0])
        with self.assertRaises(ValueError):
            edit_source(text.replace("9007199254740993", "1"),
                        dict(op="default", node="mask", param="v", value=2**53))
        for hints in ({"min": -(2**53)}, {"max": 2**53}, {"step": 2**53},
                      {"choices": [1, 2**53]}):
            with self.subTest(hints=hints), self.assertRaises(ValueError):
                br.param(**hints)

    def test_trace_source_hash_and_inline_branch(self):
        text = SOURCE.replace("close = in_range(distance, radius=0.65)  # metres from the robot\n    if close:",
                              "if in_range(distance, radius=0.65):")
        site = call(project(text)["choose_action"], "in_range")
        with br.trace() as events:
            result = invoke(text, 0.1, 0.1, True)
        self.assertEqual(result, "Shoot")
        self.assertIn(site["id"], {e["node"] for e in events})
        crlf = text.replace("\n", "\r\n").encode()
        record = br.trace_record(b"\xef\xbb\xbf" + crlf, events, result)
        self.assertEqual(record["sourceHash"], sha256(crlf).hexdigest())
        self.assertNotEqual(record["sourceHash"], br.trace_record(text, events, result)["sourceHash"])

    def test_literal_edit_preserves_utf8_crlf_and_changes_execution(self):
        text = SOURCE.replace("close", "可射门").replace("\n", "\r\n")
        edit = dict(self.site, op="param", param="radius", value=1.5)
        changed = edit_source(text, edit)
        self.assertEqual(changed, text.replace("radius=0.65", "radius=1.5"))
        self.assertEqual(invoke(changed, 1.2, 0.2, True), "Shoot")
        for value in (False, 0, 8, None, float("inf"), float("nan"), "0.4"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                edit_source(text, dict(edit, value=value))

    def test_trace_file_checks_loaded_module_even_when_only_a_node_changed(self):
        with TemporaryDirectory() as folder:
            script = Path(folder) / "striker.py"
            script.write_text(SOURCE, encoding="utf-8")
            namespace = {"__file__": str(script), "__name__": "fixture"}
            # Simulate loading stale bytecode while the file already contains new code.
            old = SOURCE.replace("distance <= radius", "distance >= radius")
            exec(compile(old, str(script), "exec"), namespace)
            with br.trace() as events:
                result = namespace["striker"](1.2, 0.2, True)
            self.assertEqual(result, "Shoot")
            with self.assertRaisesRegex(ValueError, "loaded program"):
                br.trace_file(script, events, result)
            script.write_text(old, encoding="utf-8")
            self.assertEqual(br.trace_file(script, events, result)["sourceHash"], sha256(old.encode()).hexdigest())
            with self.assertRaisesRegex(ValueError, "original"):
                br.trace_file(script, list(events), result)

    def test_insert_replace_and_connect(self):
        changed = edit_source(SOURCE, dict(self.site, op="insert", port="distance", target="add_margin"))
        self.assertEqual(invoke(SOURCE, 0.5, 0.0, True), "Shoot")
        self.assertEqual(invoke(changed, 0.5, 0.0, True), "Chase")
        perception = call(self.graphs["striker"], "ball_distance")
        site = {"graph": "striker", "node": perception["id"]}
        changed = edit_source(SOURCE, dict(site, op="replace", target="forward_distance"))
        self.assertEqual(invoke(changed, 0.2, 1.0, True), "Shoot")
        changed = edit_source(SOURCE, dict(site, op="connect", port="y", source="entry", output="ball_x"))
        self.assertEqual(invoke(changed, 0.2, 1.0, True), "Shoot")
        for edit in [dict(site, op="replace", target="intent"),
                     dict(site, op="insert", port="y", target="intent"),
                     dict(site, op="connect", port="y", source="entry", output="visible"),
                     dict(site, op="connect", port="y", source=site["node"], output="result"),
                     dict(self.site, op="param", param="distance", value=1.0)]:
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                edit_source(SOURCE, edit)

    def test_new_float_graph_can_insert_and_delete_standard_nodes(self):
        text = ("import brain as br\n\n@br.decision_graph\n"
                "def striker(value: float) -> float:\n    return value  # 原值\n").replace("\n", "\r\n")
        for target in ("response_curve", "clamp", "clamp"):
            graph = project(text)["striker"]
            node = next(n for n in graph["nodes"] if n["kind"] == "Return")
            self.assertIn(target, next(p["insertions"] for p in node["inputs"] if p["id"] == "value"))
            text = edit_source(text, dict(op="insert", graph="striker", node=node["id"],
                                          port="value", target=target))
        self.assertEqual(text.count("from brain.std import clamp"), 1)
        self.assertIn("clamp_result_ = clamp(value=clamp_result", text)
        self.assertEqual(invoke(text, 0.5), 0.25)
        self.assertEqual(text.replace("\r\n", "").count("\n"), 0)

        text = text.replace("exponent=2.0)", "exponent=2.0)  # retain this")
        for target, result in (("response_curve", 0.5), ("clamp", 1.0), ("clamp", 1.5)):
            node = call(project(text)["striker"], target)
            self.assertTrue(node["deletable"])
            text = edit_source(text, dict(op="delete", graph="striker", node=node["id"]))
            self.assertEqual(invoke(text, 0.5 if target == "response_curve" else 1.5), result)
        self.assertIn("    # retain this\r\n    return value  # 原值\r\n", text)
        self.assertEqual({n["kind"] for n in project(text)["striker"]["nodes"]}, {"Entry", "Return"})

    def test_delete_rewires_all_references_and_rejects_redefined_input(self):
        text = """import brain as br
from brain.std import clamp, weighted_sum

@br.decision_graph
def striker(value: float) -> float:
    limited = clamp(value)
    return weighted_sum(limited, limited)
"""
        node = call(project(text)["striker"], "clamp")
        edit = dict(op="delete", graph="striker", node=node["id"])
        changed = edit_source(text, edit)
        self.assertIn("return weighted_sum(value, value)", changed)
        self.assertEqual(invoke(changed, 2.0), 4.0)

        redefined = text.replace("    return", "    value = weighted_sum(value)\n    return")
        graph = project(redefined)["striker"]
        self.assertFalse(call(graph, "clamp").get("deletable"))
        self.assertFalse(graph["nodes"][-2].get("deletable"))  # inline call in return
        with self.assertRaisesRegex(ValueError, "cannot be deleted"):
            edit_source(redefined, edit)

    def test_delete_same_name_assignment_preserves_spelling_and_checks_types(self):
        text = """import brain as br
from brain.std import clamp, interval_elapsed

@br.decision_graph
def striker(value: float) -> float:
    value = clamp(value)
    return \uff56alue
"""
        node = call(project(text)["striker"], "clamp")
        self.assertTrue(node["deletable"])
        changed = edit_source(text, dict(op="delete", graph="striker", node=node["id"]))
        self.assertEqual(changed, text.replace("import clamp, interval_elapsed", "import interval_elapsed")
                         .replace("    value = clamp(value)\n", ""))
        self.assertEqual(invoke(text, 2.0), 1.0)
        self.assertEqual(invoke(changed, 2.0), 2.0)

        incompatible = text.replace("-> float", "-> bool").replace("clamp(value)", "interval_elapsed(value)")
        node = call(project(incompatible)["striker"], "interval_elapsed")
        self.assertFalse(node.get("deletable"))
        with self.assertRaisesRegex(ValueError, "cannot be deleted"):
            edit_source(incompatible, dict(op="delete", graph="striker", node=node["id"]))

    def test_insert_branch_tunes_threshold_and_runs_different_nodes(self):
        text = ("import brain as br\n\n@br.decision_graph\n"
                "def striker(value: float) -> float:\n    return \uff56alue  # original\n").replace("\n", "\r\n")
        site = next(n for n in project(text)["striker"]["nodes"] if n["kind"] == "Return")
        self.assertTrue(site["branchable"])
        changed = edit_source(text, dict(op="branch", graph="striker", node=site["id"]))
        self.assertEqual(changed, text.replace("    return", "    if \uff56alue > 0.0:\r\n        return \uff56alue\r\n    return"))
        self.assertEqual([invoke(changed, x) for x in (0.5, -0.5)], [0.5, -0.5])

        for port, target in (("true", "response_curve"), ("false", "clamp")):
            graph = project(changed)["striker"]
            branch = next(n for n in graph["nodes"] if n["kind"] == "Branch")
            result = next(dst for src, output, dst, _ in graph["links"]
                          if (src, output) == (branch["id"], port))
            changed = edit_source(changed, dict(op="insert", graph="striker", node=result,
                                                 port="value", target=target))
        self.assertEqual([invoke(changed, x) for x in (0.5, -0.5)], [0.25, 0.0])
        branch = next(n for n in project(changed)["striker"]["nodes"] if n["kind"] == "Branch")
        changed = edit_source(changed, dict(op="param", graph="striker", node=branch["id"],
                                             param="right", value=1.0))
        self.assertEqual(invoke(changed, 0.5), 0.5)
        self.assertIn("    return clamp_result  # original\r\n", changed)
        self.assertNotIn("\n", changed.replace("\r\n", ""))

    def test_branch_requires_standalone_return(self):
        for dtype, body in [
            ("float", "    return (\n        value\n    )"),
            ("float", "    if True: return value\n    return 0.0"),
            ("float", "    return value;"),
        ]:
            text = ("import brain as br\n@br.decision_graph\n"
                    f"def striker(value: {dtype}) -> float:\n{body}\n")
            site = next(n for n in project(text)["striker"]["nodes"] if n["kind"] == "Return")
            with self.subTest(dtype=dtype, body=body):
                self.assertFalse(site.get("branchable"))
                with self.assertRaisesRegex(ValueError, "standalone return"):
                    edit_source(text, dict(op="branch", graph="striker", node=site["id"]))

    def test_branch_edits_compare_bool_call_and_literal_returns(self):
        text = """import brain as br

@br.decision_graph
def striker(distance: float, threshold: float, visible: bool) -> bool:
    return visible
"""
        site = {"graph": "striker", "node": next(n["id"] for n in project(text)["striker"]["nodes"] if n["kind"] == "Return")}
        compare = {"kind": "compare", "left": {"variable": "distance"}, "operator": "<=",
                   "right": {"variable": "threshold"}}
        changed = edit_source(text, dict(site, op="branch", condition=compare, returns={"true": True, "false": False}))
        self.assertIn("if distance <= threshold:", changed)
        self.assertIs(invoke(changed, 0.5, 0.5, False), True)
        self.assertIs(invoke(changed, 1.0, 0.5, True), False)
        branch = next(n for n in project(changed)["striker"]["nodes"] if n["kind"] == "Branch")
        self.assertEqual(branch["branchCondition"], compare)
        self.assertIn("clamp", next(p["insertions"] for p in branch["inputs"] if p["id"] == "left"))
        site["node"] = branch["id"]

        compare["operator"] = ">"
        flipped = edit_source(changed, dict(site, op="branch-condition", condition=compare))
        self.assertIs(invoke(flipped, 1.0, 0.5, True), True)
        flipped = edit_source(changed, dict(site, op="branch-condition",
            condition={"kind": "bool", "value": {"variable": "visible"}, "negate": True}))
        self.assertIs(invoke(flipped, 1.0, 0.5, True), False)
        self.assertIs(invoke(flipped, 1.0, 0.5, False), True)
        flipped = edit_source(changed, dict(site, op="branch-condition", condition={
            "kind": "call", "target": "interval_elapsed",
            "args": {"now": {"variable": "distance"}, "interval": {"variable": "threshold"}},
        }))
        self.assertIn("from brain.std import interval_elapsed\n", flipped)
        self.assertIs(invoke(flipped, 1.0, 0.5, True), True)
        self.assertIs(invoke(flipped, 0.0, 0.5, False), False)
        for bad in (dict(compare, operator="; raise"), dict(compare, left={"variable": "visible"}),
                    {"kind": "call", "target": "interval_elapsed", "args": {"now": {"value": True}}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                edit_source(changed, dict(site, op="branch-condition", condition=bad))

        result = next(n for n in project(text)["striker"]["nodes"] if n["kind"] == "Return")
        literal = edit_source(text, dict(site, node=result["id"], op="literal", port="value", value=False))
        self.assertIs(invoke(literal, 1.0, 0.5, True), False)

    def test_action_branch_from_literal_supports_condition_insert_edit_and_remove(self):
        text = SOURCE.replace(
            '    if close:\n        return "Shoot"\n    else:\n        return "Chase"',
            '    return "Chase"  # fallback',
        )
        graph = "choose_action"
        result = next(n for n in project(text)[graph]["nodes"] if n["kind"] == "Return")
        condition = {"kind": "compare", "left": {"variable": "distance"}, "operator": ">",
                     "right": {"value": 0.65}, "negate": True}
        changed = edit_source(text, dict(op="branch", graph=graph, node=result["id"],
                                         condition=condition, returns={"true": "Shoot", "false": "Chase"}))
        self.assertIn("if not (distance > 0.65):", changed)
        self.assertIn("return 'Chase'  # fallback", changed)
        self.assertEqual([invoke(changed, x, 0.0, True) for x in (0.5, 0.8)], ["Shoot", "Chase"])
        branch = next(n for n in project(changed)[graph]["nodes"] if n["kind"] == "Branch")
        self.assertEqual(branch["branchCondition"], condition)

        changed = edit_source(changed, dict(op="insert", graph=graph, node=branch["id"],
                                             port="left", target="add_margin"))
        self.assertIn("if not (add_margin_result > 0.65):", changed)
        self.assertEqual([invoke(changed, x, 0.0, True) for x in (0.4, 0.5)], ["Shoot", "Chase"])
        branch = next(n for n in project(changed)[graph]["nodes"] if n["kind"] == "Branch")
        tightened = dict(branch["branchCondition"], right={"value": 0.5})
        changed = edit_source(changed, dict(op="branch-condition", graph=graph,
                                             node=branch["id"], condition=tightened))
        self.assertEqual(invoke(changed, 0.4, 0.0, True), "Chase")
        self.assertEqual(invoke(changed, 0.4, 0.0, False), "Search")

        self.assertEqual(branch["branchKeep"], ["false"])
        changed = edit_source(changed, dict(op="branch-delete", graph=graph, node=branch["id"], keep="false"))
        self.assertEqual(invoke(changed, 0.1, 0.0, True), "Chase")
        self.assertIn("return 'Chase'  # fallback", changed)
        self.assertFalse(any(n["kind"] == "Branch" for n in project(changed)[graph]["nodes"]))

    def test_delete_branch_keeps_selected_suite_and_refuses_unreachable_code(self):
        text = """import brain as br

@br.decision_graph
def striker(visible: bool) -> bool:
    if visible:  # old test
        # True path
        return True
    else :  # old else
        # False path
        return False
""".replace("\n", "\r\n")
        branch = next(n for n in project(text)["striker"]["nodes"] if n["kind"] == "Branch")
        self.assertEqual(branch["branchKeep"], ["true", "false"])
        multiline = text.replace("if visible:", "if (visible\r\n    ):")
        wrapped = next(n for n in project(multiline)["striker"]["nodes"] if n["kind"] == "Branch")
        self.assertFalse(wrapped.get("branchKeep"))
        for keep in ("true", "false"):
            changed = edit_source(text, dict(graph="striker", node=branch["id"], op="branch-delete", keep=keep))
            expected = keep == "true"
            self.assertIn(f"    # {expected} path\r\n    return {expected}\r\n", changed)
            self.assertIs(invoke(changed, not expected), expected)
            self.assertNotIn("\n", changed.replace("\r\n", ""))
        guarded = text[:text.index("    else")] + "    return False\r\n"
        branch = next(n for n in project(guarded)["striker"]["nodes"] if n["kind"] == "Branch")
        self.assertEqual(branch["branchKeep"], ["false"])
        with self.assertRaisesRegex(ValueError, "Cannot discard"):
            edit_source(guarded, dict(graph="striker", node=branch["id"], op="branch-delete", keep="true"))
        changed = edit_source(guarded, dict(graph="striker", node=branch["id"], op="branch-delete", keep="false"))
        self.assertIs(invoke(changed, True), False)

    def test_comparison_and_omitted_default(self):
        text = SOURCE.replace("radius: float", "radius: float = 0.65").replace(", radius=0.65", "")
        text = text.replace("if close:", "if distance < 0.5:")
        graph = project(text)["choose_action"]
        self.assertFalse(call(graph, "in_range")["params"][0]["editable"])
        branch = next(n for n in graph["nodes"] if n["kind"] == "Branch")
        changed = edit_source(text, dict(op="param", graph=graph["id"], node=branch["id"],
                                         param="right", value=2.0))
        self.assertEqual(invoke(changed, 1.2, 0.2, True), "Shoot")
        with self.assertRaises(ValueError):
            edit_source(text, dict(self.site, op="param", param="radius", value=2.0))

    def test_insert_avoids_normalized_identifier_collision(self):
        text = SOURCE.replace("    close = in_range", "    \uff41dd_margin_result = add_margin(9.0)\n"
                              "    close = in_range")
        site = call(project(text)["choose_action"], "in_range")
        changed = edit_source(text, dict(graph="choose_action", node=site["id"], op="insert",
                                        port="distance", target="add_margin"))
        self.assertIn("add_margin_result_ = add_margin(distance=distance)", changed)
        self.assertIn("in_range(add_margin_result_, radius=0.65)", changed)

    def test_rejects_ambiguous_data_flow_and_incomplete_source(self):
        for bad in [SOURCE.replace("if close:", "while close:"), SOURCE + "\n(",
                    SOURCE.replace("if close:", "if close:\n        close = in_range(distance, 0.3)")
                          .replace('return "Shoot"', 'pass'),
                    SOURCE.replace("ball_distance(ball_x, ball_y)", "unknown(ball_x)")]:
            with self.subTest(text=bad[-120:]):
                self.assertTrue(inspect_source(bad)["diagnostics"])
                with self.assertRaises(ValueError):
                    edit_source(bad, dict(self.site, op="param", param="radius", value=2.0))

    def test_rejects_recursive_substitution_and_existing_cycles(self):
        text = """import brain as br
@br.behavior_graph
def parent(x: int) -> int:
    return child(x)
@br.behavior_graph
def child(x: int) -> int:
    return x
@br.behavior_graph
def ancestor(x: int) -> int:
    return parent(x)
@br.behavior_graph
def alternative(x: int) -> int:
    return x
"""
        site = call(project(text)["parent"], "child")
        self.assertEqual(site["replacements"], ["alternative"])
        for target in ("parent", "ancestor"):
            with self.subTest(target=target):
                with self.assertRaises(ValueError):
                    edit_source(text, dict(op="replace", graph="parent", node=site["id"], target=target))
                changed = text.replace("return child(x)", f"return {target}(x)")
                self.assertIn("Recursive", inspect_source(changed)["diagnostics"][0])

    def test_rejects_module_rebindings_and_duplicate_arguments(self):
        for stmt in ("in_range = lambda x, y: False", "import math as in_range",
                     "from math import sqrt as br", "br.node = int", "del choose_action"):
            with self.subTest(stmt=stmt):
                self.assertTrue(inspect_source(SOURCE + "\n" + stmt)["diagnostics"])
        invalid = SOURCE.replace("ball_y: float", "ball_x: float")
        self.assertTrue(inspect_source(invalid)["diagnostics"])

    def test_node_only_catalog_default_roundtrip(self):
        text = """from brain import node
@node(params={"limit": {"label": "Range", "min": 0.1, "max": 1.5, "unit": "m"}})
def close(x: float, *, limit: float = 0.5) -> bool:  # retain this
    return x < limit
""".replace("\n", "\r\n")
        model = inspect_source(text)
        self.assertEqual(model["graphs"], [])
        self.assertEqual(model["catalog"][0]["params"], [
            dict(id="limit", label="Range", min=0.1, max=1.5, unit="m", value=0.5, editable=True)
        ])
        edit = dict(op="default", node="close", param="limit", value=1.2)
        changed = edit_source(text, edit)
        self.assertEqual(changed, text.replace("= 0.5", "= 1.2"))
        fixture = {}
        exec(changed, fixture)
        self.assertTrue(fixture["close"](1.0))
        for invalid in (dict(edit, param="x"), dict(edit, value=1.6)):
            with self.assertRaises(ValueError):
                edit_source(text, invalid)


if __name__ == "__main__":
    unittest.main()
