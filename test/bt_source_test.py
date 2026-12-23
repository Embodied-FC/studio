"""BehaviorTree.CPP projection and source-preserving edit tests."""

import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from adapters.behaviortree import edit_source, inspect_source


XML = """\ufeff<?xml version="1.0" encoding="UTF-8"?>
<root BTCPP_format="4" main_tree_to_execute="Play">
  <include path="missing.xml" />
  <BehaviorTree ID="Find"><Look /></BehaviorTree>
  <BehaviorTree ID="Play">
    <ReactiveSequence name="正常比赛">
      <SubTree ID="Find" _autoremap="true" />
      <!-- Shoot speed='4.50' -->
      <Shoot _while="x > 0 &amp;&amp; y &lt; 1"
             speed = '4.50' target="{goal}" />
      <SubTree ID="Outside" />
    </ReactiveSequence>
  </BehaviorTree>
  <TreeNodesModel><Action ID="Shoot" /></TreeNodesModel>
</root>
""".replace("\n", "\r\n")


def values(node):
    return {p["id"]: p["value"] for p in node["params"]}


class BehaviorSource(unittest.TestCase):
    def test_tree_structure_and_inert_references(self):
        with patch("builtins.open", side_effect=AssertionError("opened an include")):
            doc = inspect_source(XML)
        self.assertEqual(doc["entry"], "Play")
        self.assertEqual(doc["includes"], ["missing.xml"])
        self.assertIn("missing.xml", doc["diagnostics"][0])
        self.assertEqual([g["id"] for g in doc["graphs"]], ["Find", "Play"])
        graph = doc["graphs"][1]
        self.assertEqual(graph["kind"], "Behavior")
        root, find, shoot, outside = graph["nodes"]
        self.assertEqual(values(root), {"name": "正常比赛"})
        self.assertEqual(find["ref"], "Find")
        self.assertEqual(values(find), {"_autoremap": "true"})
        self.assertNotIn("ref", outside)
        self.assertEqual(outside["externalRef"], "Outside")
        self.assertEqual(shoot["line"], 9)
        self.assertEqual(values(shoot), {"_while": "x > 0 && y < 1",
                                         "speed": "4.50", "target": "{goal}"})
        self.assertFalse(root["canMoveUp"] or root["canMoveDown"])
        self.assertFalse(find["canMoveUp"])
        self.assertTrue(shoot["canMoveUp"] and shoot["canMoveDown"])
        self.assertFalse(outside["canMoveDown"])
        self.assertEqual(len(graph["links"]), 3)
        for link, pin, child in zip(graph["links"], root["outputs"], graph["nodes"][1:]):
            incoming, = child["inputs"]
            self.assertEqual(link, [root["id"], pin["id"], child["id"], incoming["id"]])
            self.assertEqual(pin["type"], "exec")
            self.assertEqual(incoming["type"], "exec")

    def test_attribute_only_and_noop(self):
        edit = dict(op="param", graph="Play", node="0.1", param="speed", value="5")
        self.assertEqual(edit_source(XML, edit), XML.replace("speed = '4.50'", "speed = '5'"))
        edit.update(param="_while", value="x > 0 && y < 1")
        self.assertEqual(edit_source(XML, edit), XML)
        for param in ("speed", "_while"):
            edit.update(param=param, value="""中文 ' " < > & \r\n\t /> <Run/>""")
            result = inspect_source(edit_source(XML, edit))
            self.assertEqual(values(result["graphs"][1]["nodes"][2])[param], edit["value"])

    def test_ros_package_is_never_resolved_as_a_local_include(self):
        for local in ("", '<include path="outside.xml"/>'):
            source = XML.replace('<include path="missing.xml" />',
                                 local + '<include ros_pkg="other" path="outside.xml"/>')
            doc = inspect_source(source)
            self.assertEqual(doc["includes"], [])
            self.assertIn("ros_pkg", doc["diagnostics"][0])
            nodes = doc["graphs"][1]["nodes"]
            self.assertEqual(nodes[1]["ref"], "Find")
            self.assertNotIn("externalRef", nodes[-1])
            edit = dict(op="param", graph="Play", node="0.1", param="speed", value="5")
            self.assertEqual(edit_source(source, edit), source.replace("speed = '4.50'", "speed = '5'"))

    def test_swap_complete_siblings_and_preserve_gap(self):
        before = "<BehaviorTree><Sequence>"
        first = '<Sequence><Sequence/><!-- nested --></Sequence >'
        gap = "\n  <!-- 留在这里 -->\n  "
        second = "<Shoot speed='4.5'/>"
        after = "</Sequence></BehaviorTree>"
        original = before + first + gap + second + after
        swapped = before + second + gap + first + after
        edit = dict(op="move", graph="MainTree", node="0.1", direction="up")
        self.assertEqual(edit_source(original, edit), swapped)
        edit.update(node="0.0", direction="down")
        self.assertEqual(edit_source(swapped, edit), original)

    def test_unsafe_or_invalid_source(self):
        for text in (
            '<!DOCTYPE root SYSTEM "file:///secret">' + XML[XML.index("<root"):],
            '<!DOCTYPE root [<!ENTITY e "x">]><BehaviorTree><A v="&e;"/></BehaviorTree>',
            '<BehaviorTree><A v="&unknown;" /></BehaviorTree>',
            '<root><include path="only.xml" /></root>',
            '<BehaviorTree><A/><B/></BehaviorTree>',
            '<BehaviorTree><A/></BehaviorTree>'.encode("utf-16-le").decode(),
            '<BehaviorTree><A></BehaviorTree>',
            '<root>' + '<BehaviorTree ID="A"><A/></BehaviorTree>' * 2 + '</root>',
            '<BehaviorTree>' + '<A>' * 260 + '</A>' * 260 + '</BehaviorTree>',
        ):
            with self.subTest(text=text[:50]), self.assertRaises(ValueError):
                inspect_source(text)

    def test_reject_invalid_edits(self):
        edit = dict(op="param", graph="Play", node="0.1", param="speed", value="5")
        for change in (
            {"graph": "Other"}, {"node": "0.123"}, {"op": "replace"},
            {"param": "nonexistent"}, {"node": "0.0", "param": "ID"},
            {"value": None}, {"value": 5}, {"value": "\0"},
            {"op": "move", "direction": "left"},
            {"op": "move", "direction": "up", "node": "0.0"},
            {"op": "move", "direction": "down", "node": "0.2"},
            {"op": "move", "direction": "up", "node": "0"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                edit_source(XML, edit | change)

    def test_sample(self):
        doc = inspect_source((ROOT / "vscode/examples/python-source/tree.xml").read_text("utf-8"))
        self.assertEqual(doc["entry"], "Striker")
        self.assertEqual(doc["graphs"][0]["nodes"][3]["ref"], "Approach")

    @unittest.skipUnless(os.environ.get("T2_ROOT"), "optional T2 behavior tree corpus")
    def test_t2_xml_corpus_round_trip(self):
        package = Path(os.environ["T2_ROOT"]) / "src/brain"
        folder = package / "src/behaviortree"
        if not folder.is_dir():
            folder = package / "behavior_trees"
        files = sorted(folder.rglob("*.xml"))
        self.assertIn(folder / "game.xml", files)
        nodes = attributes = swaps = 0
        for path in files:
            with self.subTest(file=path.relative_to(folder)):
                original = path.read_bytes()
                text = original.decode("utf-8")
                for tree in inspect_source(text)["graphs"]:
                    for node in tree["nodes"]:
                        nodes += 1
                        site = dict(graph=tree["id"], node=node["id"])
                        for param in node["params"]:
                            edit = dict(site, op="param", param=param["id"], value=param["value"])
                            self.assertEqual(edit_source(text, edit).encode(), original)
                            attributes += 1
                        if node["canMoveUp"]:
                            prefix, _, pos = node["id"].rpartition(".")
                            swapped = edit_source(text, dict(site, op="move", direction="up"))
                            undo = dict(site, op="move", node=f"{prefix}.{int(pos) - 1}", direction="down")
                            self.assertEqual(edit_source(swapped, undo).encode(), original)
                            swaps += 1
        self.assertGreater(min(nodes, attributes, swaps), 0)
        print(f"T2 XML: {len(files)} files, {nodes} nodes, {attributes} attributes, {swaps} sibling round trips")


if __name__ == "__main__":
    unittest.main()
