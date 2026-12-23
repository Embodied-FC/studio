"""Project BehaviorTree.CPP XML without loading includes or running the tree."""

from dataclasses import dataclass, field
import re
from xml.parsers import expat
from xml.sax.saxutils import escape


@dataclass
class _Element:
    tag: str
    attrs: dict[str, str]
    line: int
    start: int
    end: int = 0
    spans: dict[str, tuple[int, int]] = field(default_factory=dict)
    children: list["_Element"] = field(default_factory=list)


# Only scan already parsed attributes. Expat provides decoded values, but not
# the positions of the original quotes, escapes and whitespace.
_ATTR = re.compile(rb"""\s+([^\s=]+)\s*=\s*(["'])(.*?)\2""", re.DOTALL)


def _parse(data: bytes) -> _Element:
    # A text buffer is already decoded. NUL could trigger UTF-16 detection,
    # which would invalidate the UTF-8 source spans used below.
    if b"\0" in data:
        raise ValueError("Unexpected NUL in XML text")
    parser = expat.ParserCreate("UTF-8")
    stack = []
    root = None

    def reject_dtd(*_):
        raise ValueError("DTD and external entities are not supported")

    def start(tag, attrs):
        nonlocal root
        if len(stack) >= 256:
            raise ValueError("Behavior tree nesting is too deep")
        elem = _Element(tag, attrs, parser.CurrentLineNumber, parser.CurrentByteIndex)
        offset = elem.start + 1 + len(tag.encode())
        for _ in attrs:
            match = _ATTR.match(data, offset)
            if not match:
                raise ValueError(f"Cannot locate XML attributes on line {elem.line}")
            elem.spans[match[1].decode()] = match.span(3)
            offset = match.end()
        close = data.index(b">", offset)
        if data[close - 1] == ord("/"):
            elem.end = close + 1
        if stack:
            stack[-1].children.append(elem)
        else:
            root = elem
        stack.append(elem)

    def end(_):
        elem = stack.pop()
        if not elem.end:
            elem.end = data.index(b">", parser.CurrentByteIndex) + 1

    parser.StartDoctypeDeclHandler = reject_dtd
    parser.ExternalEntityRefHandler = reject_dtd
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    try:
        parser.Parse(data, True)
    except expat.ExpatError as error:
        raise ValueError(f"Invalid XML: {error}") from error
    return root


def _document(data):
    root = _parse(data)
    diagnostics = []
    includes = []
    if root.tag == "BehaviorTree":
        definitions = [root]
    elif root.tag == "root":
        definitions = [c for c in root.children if c.tag == "BehaviorTree"]
        # A package include can define the same ID as a local file. Without a
        # ROS package index we cannot disambiguate even a mixed include list.
        package_paths = any(c.tag == "include" and "ros_pkg" in c.attrs for c in root.children)
        if package_paths:
            diagnostics.append("External navigation disabled: ros_pkg requires ROS package resolution")
        for child in root.children:
            if child.tag == "include" and not package_paths:
                includes.append(child.attrs.get("path", ""))
                diagnostics.append(f"External include not loaded: {child.attrs.get('path', '')}")
    else:
        raise ValueError("Expected <root> or <BehaviorTree>")
    if not definitions:
        raise ValueError("No local BehaviorTree definition")

    trees = {}
    for tree in definitions:
        name = tree.attrs.get("ID", "MainTree" if len(definitions) == 1 else "")
        if not name.strip() or name in trees:
            raise ValueError(f"Missing or duplicate BehaviorTree ID on line {tree.line}")
        if len(tree.children) != 1:
            raise ValueError(f"BehaviorTree {name} must have one root node")
        trees[name] = tree
    entry = root.attrs.get("main_tree_to_execute", next(iter(trees)))
    if entry not in trees:
        diagnostics.append(f"Entry tree not defined in this file: {entry}")
        entry = next(iter(trees))
    return entry, trees, diagnostics, includes


def _walk(parent, prefix=""):
    for index, child in enumerate(parent.children):
        key = f"{prefix}{index}"
        yield key, parent, index, child
        yield from _walk(child, f"{key}.")


def _exec(pin, label):
    return {"id": pin, "label": label, "type": "exec"}


def inspect_source(text: str) -> dict:
    entry, trees, diagnostics, includes = _document(text.encode())
    graphs = []
    for name, tree in trees.items():
        nodes, links = [], []
        for key, parent, index, child in _walk(tree):
            attrs = child.attrs
            target = attrs.get("ID")
            node = {
                "id": key,
                "label": f"{child.tag} · {target}" if target else child.tag,
                "kind": child.tag,
                "line": child.line,
                "params": [{"id": k, "label": k, "value": v}
                           for k, v in attrs.items() if k != "ID"],
                "inputs": [] if parent is tree else [_exec("in", "Tick")],
                "outputs": [],
                "canMoveUp": index > 0,
                "canMoveDown": index + 1 < len(parent.children),
            }
            details = [attrs["name"]] if "name" in attrs else []
            if "_while" in attrs:
                details.append(f"_while: {attrs['_while']}")
            if child.tag in ("SubTree", "SubTreePlus"):
                if target in trees:
                    node["ref"] = target
                else:
                    if target and includes:
                        node["externalRef"] = target
                    details.append("Subtree not defined in this file")
            if details:
                node["detail"] = " · ".join(details)
            for pos in range(len(child.children)):
                pin = f"child{pos}"
                node["outputs"].append(_exec(pin, str(pos + 1)))
                links.append([key, pin, f"{key}.{pos}", "in"])
            nodes.append(node)
        graphs.append({"id": name, "kind": "Behavior", "line": tree.line, "nodes": nodes, "links": links})
    return {"entry": entry, "graphs": graphs, "diagnostics": diagnostics, "includes": includes}


def edit_source(text: str, edit: dict) -> str:
    data = text.encode()
    _, trees, _, _ = _document(data)
    if not isinstance(edit, dict) or not isinstance(edit.get("graph"), str):
        raise ValueError("Expected an edit with a BehaviorTree ID")
    tree = trees.get(edit["graph"])
    if tree is None:
        raise ValueError("Unknown BehaviorTree ID")
    for key, parent, index, child in _walk(tree):
        if key == edit.get("node"):
            break
    else:
        raise ValueError("Unknown behavior node")

    if edit.get("op") == "param":
        param, value = edit.get("param"), edit.get("value")
        if not isinstance(param, str) or param == "ID" or param not in child.spans:
            raise ValueError("Unknown or read-only XML attribute")
        if not isinstance(value, str):
            raise ValueError("XML attribute values must be strings")
        if value == child.attrs[param]:
            return text
        start, end = child.spans[param]
        quote = chr(data[start - 1])
        escaped = escape(value, {quote: "&quot;" if quote == '"' else "&apos;",
                                 "\r": "&#13;", "\n": "&#10;", "\t": "&#9;"})
        updated = data[:start] + escaped.encode() + data[end:]
    elif edit.get("op") == "move":
        direction = edit.get("direction")
        if direction not in ("up", "down"):
            raise ValueError("Expected move direction up or down")
        other = index + (-1 if direction == "up" else 1)
        if not 0 <= other < len(parent.children):
            raise ValueError("Cannot move beyond sibling list")
        first, second = sorted((child, parent.children[other]), key=lambda e: e.start)
        updated = (data[:first.start] + data[second.start:second.end]
                   + data[first.end:second.start] + data[first.start:first.end]
                   + data[second.end:])
    else:
        raise ValueError("Unknown behavior edit")
    _parse(updated)
    return updated.decode()
