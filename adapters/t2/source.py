"""Resolve T2 teacher leaf names against the full production XML source."""

from collections import defaultdict

from adapters.behaviortree import inspect_source


NON_ACTION = {"SubTree", "SubTreePlus", "Condition"}


def source_actions(source, graph, entry):
    """Map only names uniquely identifiable in the production source closure."""
    source = source.resolve()
    names = defaultdict(list)
    visited = set()
    selected = False

    def visit(path):
        nonlocal selected
        path = path.resolve()
        if path in visited:
            return
        visited.add(path)
        projection = inspect_source(path.read_text(encoding="utf-8"))
        if any("ros_pkg" in item for item in projection["diagnostics"]):
            raise ValueError(f"Cannot resolve ROS package includes in {path}")
        for tree in projection["graphs"]:
            if path == source and tree["id"] == graph:
                selected = True
            for node in tree["nodes"]:
                name = node["kind"]
                if node["outputs"] or name in NON_ACTION:
                    continue
                if name == "Action":
                    _, _, name = node["label"].partition(" \u00b7 ")
                if name:
                    names[name].append((path, tree["id"], node["id"]))
        for include in projection["includes"]:
            visit(path.parent / include)

    visit(entry)
    if not selected:
        raise ValueError(f"BehaviorTree {graph!r} in {source} is not defined by {entry} or its includes")
    return {name: matches[0][2] for name, matches in names.items()
            if len(matches) == 1 and matches[0][:2] == (source, graph)}
