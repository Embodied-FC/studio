"""Static Python projections. No imports, evaluation or execution of the inspected file."""

import ast
import os
from pathlib import Path
import re
import stat
from unicodedata import normalize

from ._definitions import (
    _binding_scope, _native_definitions, _node_definitions, binding_import, binding_name,
    check, compatible, definitions, generated_binding, validate, literal,
    STANDARD_MODULE, standard_nodes, standard_digest,
)
from ._projection import BRANCH_TYPES, COMPARISONS, Projection
from ._signatures import apply_signature_edit, graph_signature
from ._calls import describe_calls, place_call, delete_call


def binding_names(text):
    """Return the explicit legacy and project module imports without loading them."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError, RecursionError):
        return []
    _binding_scope(tree)
    return sorted({stmt.module for stmt in tree.body if binding_import(stmt)})


def binding_paths(source, module):
    """Find a module's source and optional declaration next to its graph directory."""
    if not binding_name(module):
        raise ValueError(f"Invalid Brain node module: {module!r}")
    source = Path(source)
    directory = source.parent.resolve(strict=True)
    if "." in module:
        if directory.name != "graph":
            raise ValueError(f"{module} must be imported from a graph/ source file")
        directory = directory.parent / "node"
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError(f"Expected a regular sibling node/ directory for {module}")
    filename = directory / module.rpartition(".")[2]
    return filename.with_suffix(".py"), filename.with_suffix(".pyi")


def _read_binding(path):
    try:
        before = path.lstat()
    except FileNotFoundError:
        return None
    limit = 512 * 1024
    if not stat.S_ISREG(before.st_mode) or path.resolve() != path:
        raise ValueError(f"Brain node definitions must be regular files: {path}")
    if before.st_size > limit:
        raise ValueError(f"Brain node definition exceeds 512 KiB: {path}")
    with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | os.O_NONBLOCK), "rb") as handle:
        opened = os.fstat(handle.fileno())
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(opened, before):
            raise ValueError(f"Brain node definition changed: {path}")
        content = handle.read(limit + 1)
        after = path.lstat()
    if (len(content) != before.st_size or not os.path.samestat(before, after)
            or (before.st_mtime_ns, before.st_ctime_ns) != (after.st_mtime_ns, after.st_ctime_ns)):
        raise ValueError(f"Brain node definition changed: {path}")
    return content


def read_binding_files(source, text, *, runtime=False):
    """Read only explicit imports; use declarations preferentially for native compilation."""
    names = binding_names(text)
    if len(names) > 16:
        raise ValueError("More than 16 Brain node modules")
    files, stubs = {}, {}
    total = 0
    for module in names:
        py, pyi = binding_paths(source, module)
        stub = _read_binding(pyi)
        chosen = py if runtime or stub is None else pyi
        content = stub if chosen == pyi else _read_binding(py)
        if content is None:
            raise ValueError(f"Missing {module}.py: build the C++ nodes or provide a Python node module")
        if not runtime and chosen == py and generated_binding(content.decode("utf-8-sig")):
            raise ValueError(f"Missing {module}.pyi: generate a static C++ node declaration")
        files[module] = (chosen, content)
        if runtime and stub is not None:
            stubs[module] = stub.decode("utf-8-sig")
        total += len(content) + (len(stub) if runtime and stub is not None else 0)
        if total > 2 * 1024 * 1024:
            raise ValueError("Brain node definitions exceed 2 MiB")
    return files, stubs


def validate_binding_stubs(bindings, stubs):
    """A local executable wrapper must expose exactly the checked-in node catalog."""
    def signatures(module, text):
        result = {}
        for name, definition in _native_definitions(module, text).items():
            description = definition.describe()
            del description["line"]
            result[name] = (description, len(definition.fn.args.args))
        return result

    for name, stub in stubs.items():
        if signatures(name, bindings.get(name)) != signatures(name, stub):
            raise ValueError(f"{name}.py differs from {name}.pyi; rebuild the C++ node bindings")


def _bound_names(tree):
    result = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
                             ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
            result.add(node.name)
        elif isinstance(node, ast.MatchMapping):
            result.add(node.rest)
        elif isinstance(node, ast.arg):
            result.add(node.arg)
        elif isinstance(node, ast.alias):
            result.add(node.asname or node.name.split(".")[0])
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            result.add(node.id)
    return result


def _shared_definitions(tree, catalog, project_nodes):
    has_graph = any(item.kind != "Node" for item in catalog.values())
    if not project_nodes and not has_graph:
        return {}
    if project_nodes is None:
        project_nodes = {}
    if not isinstance(project_nodes, dict) or not all(
        binding_name(module) and module.startswith("node.") and isinstance(text, str)
        for module, text in project_nodes.items()
    ):
        raise ValueError("Invalid project node modules")
    used = _bound_names(tree) | set(catalog)
    candidates = {}
    ambiguous = set()
    for module, text in sorted(project_nodes.items()):
        try:
            library = _node_definitions(module, text)
            for item in library.values():
                item.describe()
        except _INVALID:
            # A half-written unused module must not hide otherwise valid graphs.
            continue
        for name, item in library.items():
            if name in used:
                continue
            if name in candidates:
                ambiguous.add(name)
            item.binding, item.shared = module, True
            candidates[name] = item
    if has_graph:
        for name, item in standard_nodes().items():
            if name not in used and name not in candidates:
                item.binding, item.shared = STANDARD_MODULE, True
                candidates[name] = item
    return {name: item for name, item in candidates.items() if name not in ambiguous}


def _read(text, bindings, project_nodes=None):
    tree = ast.parse(text)
    # Parsing alone accepts duplicate parameters and invalid scopes. Never run the code.
    compile(tree, "<brain-source>", "exec", dont_inherit=True)
    catalog = definitions(tree, {**(project_nodes or {}), **(bindings or {})})
    if generated_binding(text):
        for item in catalog.values():
            item.binding = "C++"
            item.native = True
    shared = _shared_definitions(tree, catalog, project_nodes)
    lines = re.split(rb"\r\n?|\n", text.encode("utf-8"))
    graphs = {}
    views = []
    for name, item in catalog.items():
        if item.kind != "Node":
            graph = Projection(item, catalog, lines, shared)
            view = graph.project()
            describe_calls(graph)
            view["signature"] = graph_signature(item)
            views.append(view)
            graphs[name] = graph
    entry = next((name for name in graphs if catalog[name].kind == "Behavior"),
                 next(iter(graphs), ""))
    return {"graphs": views, "entry": entry, "diagnostics": [],
            **({"standardDigest": standard_digest()} if any(i.binding == STANDARD_MODULE for i in catalog.values()) else {}),
            "catalog": [item.describe() for item in (*catalog.values(), *shared.values())]}, graphs, catalog


_INVALID = (ValueError, SyntaxError, TypeError, OverflowError, RecursionError)


def inspect_source(text, *, bindings=None, project_nodes=None):
    """Return a JSON-safe projection, or diagnostics with no editable graph."""
    try:
        return _read(text, bindings, project_nodes)[0]
    except _INVALID as exc:
        return {"graphs": [], "entry": "", "catalog": [], "diagnostics": [str(exc)]}


class _Source:
    """Python AST columns are UTF-8 byte offsets, even for Unicode source strings."""

    def __init__(self, text):
        self.data = text.encode("utf-8")
        self.lines = [0] + [m.end() for m in re.finditer(rb"\r\n?|\n", self.data)]

    def replace(self, expr, value):
        start = self.lines[expr.lineno - 1] + expr.col_offset
        end = self.lines[expr.end_lineno - 1] + expr.end_col_offset
        self.data = self.data[:start] + value.encode() + self.data[end:]

    def parameter(self, expr, value, dtype, hints):
        check(expr.lineno == expr.end_lineno, expr, "cannot replace a multiline argument")
        if type(value) not in (str, float, int, bool):
            raise ValueError("Expected a primitive value")
        validate(value, dtype, hints)
        self.replace(expr, repr(value))

    def insert(self, stmt, expr, function, item):
        start = self.lines[stmt.lineno - 1]
        indent = self.data[start:start + stmt.col_offset]
        check(not indent.strip(), stmt, "insert requires a statement on its own line")
        newline = re.search(rb"\r\n?|\n", self.data[start:]) or re.search(rb"\r\n?|\n", self.data)
        name = f"{function}_result"
        # Python normalizes identifiers even when their original spelling differs.
        normalized = normalize("NFKC", self.data.decode("utf-8"))
        while name in normalized:
            name += "_"
        first, *rest = item.inputs
        args = [f"{first}={expr.id}", *(f"{key}={literal(item.defaults[key])!r}" for key in rest)]
        line = f"{name} = {function}({', '.join(args)})"
        self.replace(expr, name)
        self.data = (self.data[:start] + indent + line.encode()
                     + (newline.group() if newline else b"\n") + self.data[start:])

    def branch(self, stmt, expr, condition=None, returns=None):
        start = self.lines[stmt.lineno - 1]
        indent = self.data[start:start + stmt.col_offset]
        variable = self.data[start + expr.col_offset:start + expr.end_col_offset]
        match = re.search(rb"\r\n?|\n", self.data[start:]) or re.search(rb"\r\n?|\n", self.data)
        newline = match.group() if match else b"\n"
        if condition is None:
            condition = variable + b" > 0.0"
        else:
            condition = condition.encode()
        child = b"\t" if indent and not indent.strip(b"\t") else b"    "
        lines = (indent + b"if " + condition + b":" + newline
                 + indent + child + b"return " + (returns[0] if returns else variable) + newline)
        if returns:
            self.replace(expr, returns[1].decode())
        self.data = self.data[:start] + lines + self.data[start:]

    def remove_branch(self, stmt, keep):
        body = stmt.body if keep == "true" else stmt.orelse
        start = self.lines[stmt.lineno - 1]
        end = self.lines[stmt.end_lineno] if stmt.end_lineno < len(self.lines) else len(self.data)
        lines = self.data[start:end].splitlines(keepends=True)
        parent = lines[0][:stmt.col_offset]
        if body:
            anchor = body[0].lineno - stmt.lineno
            child = lines[anchor][:body[0].col_offset]
            before = 1 if keep == "true" else stmt.body[-1].end_lineno - stmt.lineno + 1
            if keep == "false":
                before = next(i + 1 for i in range(before, anchor)
                              if lines[i].partition(b"#")[0].strip().rstrip(b":").strip() == b"else")
            content = lines[before:body[-1].end_lineno - stmt.lineno + 1]
            result = [parent + line[len(child):] if line.startswith(child) else line for line in content]
        else:
            result = []
        self.data = self.data[:start] + b"".join(result) + self.data[end:]

    def delete(self, stmt, variable, uses):
        # Rewrite later references first so the original AST offsets still apply.
        for expr in sorted(uses, key=lambda expr: (expr.lineno, expr.col_offset), reverse=True):
            self.replace(expr, variable)
        start = self.lines[stmt.lineno - 1]
        end = self.lines[stmt.lineno] if stmt.lineno < len(self.lines) else len(self.data)
        suffix = self.data[start + stmt.end_col_offset:end]
        if suffix.lstrip(b" \t").startswith(b"#"):
            self.data = self.data[:start + stmt.col_offset] + suffix.lstrip(b" \t") + self.data[end:]
        else:
            self.data = self.data[:start] + self.data[end:]

    def import_node(self, tree, item):
        anchor = None
        for index, stmt in enumerate(tree.body):
            if (isinstance(stmt, (ast.Import, ast.ImportFrom))
                    or (index == 0 and ast.get_docstring(tree) is not None)):
                anchor = stmt
            else:
                break
        if anchor is None:
            first = tree.body[0]
            start = self.lines[min([first.lineno, *(dec.lineno for dec in getattr(first, "decorator_list", []))]) - 1]
        else:
            start = self.lines[anchor.end_lineno]
        newline = re.search(rb"\r\n?|\n", self.data)
        line = f"from {item.binding} import {item.fn.name}".encode()
        self.data = self.data[:start] + line + (newline.group() if newline else b"\n") + self.data[start:]


def _branch_operand(operand, variables):
    if type(operand) is not dict:
        raise ValueError("Expected a branch variable or literal")
    if operand.keys() == {"variable"}:
        name = operand["variable"]
        if not isinstance(name, str) or name not in variables:
            raise ValueError("Unknown branch variable")
        return name, variables[name]
    if operand.keys() != {"value"} or type(operand["value"]).__name__ not in BRANCH_TYPES:
        raise ValueError("Expected a primitive branch literal")
    value = operand["value"]
    dtype = type(value).__name__
    validate(value, dtype, {})
    return repr(value), dtype


def _branch_condition(options, condition):
    if type(condition) is not dict:
        raise ValueError("Expected a branch condition")
    variables = dict(options["variables"])
    kind = condition["kind"]
    negate = condition.get("negate", False)
    if type(negate) is not bool:
        raise ValueError("Expected boolean negation")
    if kind == "compare":
        left, lhs = _branch_operand(condition["left"], variables)
        right, rhs = _branch_operand(condition["right"], variables)
        operator = condition["operator"]
        if (operator not in COMPARISONS.values()
                or not (compatible(lhs, rhs) or compatible(rhs, lhs))
                or (lhs == "bool" and operator not in ("==", "!="))):
            raise ValueError("Incompatible comparison")
        if lhs == "float" and rhs == "int" and "value" in condition["right"]:
            right = repr(float(condition["right"]["value"]))
        if rhs == "float" and lhs == "int" and "value" in condition["left"]:
            left = repr(float(condition["left"]["value"]))
        comparison = f"{left} {operator} {right}"
        return (f"not ({comparison})" if negate else comparison), None
    prefix = "not " if negate else ""
    if kind == "bool":
        expr, dtype = _branch_operand(condition["value"], variables)
        if dtype != "bool":
            raise ValueError("Expected a boolean variable or literal")
        return prefix + expr, None
    if kind == "call":
        target = condition["target"]
        item = next((item for item in options["calls"] if item["id"] == target), None)
        if item is None:
            raise ValueError("Unknown or incompatible condition function")
        args = condition.get("args", {})
        if type(args) is not dict or set(args) - {p["id"] for p in item["inputs"]}:
            raise ValueError("Invalid condition arguments")
        rendered = []
        for pin in item["inputs"]:
            name = pin["id"]
            if name not in args and "value" in pin:
                continue
            expr, dtype = _branch_operand(args.get(name), variables)
            if not compatible(dtype, pin["type"]):
                raise ValueError(f"Expected {pin['type']} for {name}")
            rendered.append(f"{name}={expr}")
        return f"{prefix}{target}({', '.join(rendered)})", target
    raise ValueError("Unknown branch condition")


def _return_value(value, dtype):
    if type(value).__name__ not in BRANCH_TYPES:
        raise ValueError("Expected a primitive return value")
    validate(value, dtype, {})
    return repr(float(value) if dtype == "float" and type(value) is int else value)


def _apply_graph(source, graph, edit):
    key = edit["node"]
    node = graph.nodes[key]
    op = edit["op"]
    if op == "replace":
        target = edit["target"]
        if target not in node.get("replacements", []):
            raise ValueError("Incompatible replacement")
        source.replace(graph.calls[key].func, target)
        return graph.options[target]
    elif op == "place":
        return place_call(source, graph, edit)
    elif op == "delete":
        delete_call(source, graph, key)
    elif op == "branch":
        if not node.get("branchable"):
            raise ValueError("Expected a standalone return of a primitive")
        expr = graph.arguments[key, "value"]
        options = node["branchOptions"]
        target = None
        if "condition" in edit:
            condition, target = _branch_condition(options, edit["condition"])
        elif (isinstance(expr, ast.Name) and options["returnType"] == "float"
              and dict(options["variables"])[expr.id] == "float"):
            condition = None  # Preserve byte spelling for the toolbar shortcut.
        else:
            raise ValueError("Expected a condition for this branch")
        returns = None
        if "returns" in edit:
            values = edit["returns"]
            if type(values) is not dict or values.keys() != {"true", "false"}:
                raise ValueError("Expected literal values for both branch outcomes")
            returns = tuple(_return_value(values[k], options["returnType"]).encode()
                            for k in ("true", "false"))
        source.branch(graph.statements[key], expr, condition, returns)
        return graph.options[target] if target else None
    elif op == "branch-condition":
        if node["kind"] != "Branch" or "branchOptions" not in node:
            raise ValueError("Branch condition cannot be edited here")
        test, target = _branch_condition(node["branchOptions"], edit["condition"])
        source.replace(graph.statements[key].test, test)
        return graph.options[target] if target else None
    elif op == "branch-delete":
        keep = edit["keep"]
        if keep not in node.get("branchKeep", []):
            raise ValueError("Cannot discard this branch path")
        source.remove_branch(graph.statements[key], keep)
    elif op == "literal":
        if not node.get("branchable") or edit.get("port") != "value":
            raise ValueError("Expected a standalone return of a primitive")
        source.replace(graph.arguments[key, "value"], _return_value(edit["value"], node["branchOptions"]["returnType"]))
    elif op in ("param", "connect", "insert"):
        name = edit["param" if op == "param" else "port"]
        expr = graph.arguments[key, name]
        port = next(p for p in node["inputs"] if p["id"] == name)
        check(expr.lineno == expr.end_lineno, expr, "cannot replace a multiline argument")
        if op == "param":
            hints = next(p for p in node["params"] if p["id"] == name and p["editable"])
            source.parameter(expr, edit["value"], port["type"], hints)
        elif op == "connect":
            output = (edit["source"], edit["output"])
            for variable, (src, pin, dtype) in graph.variables[key, name].items():
                if (src, pin) == output and compatible(dtype, port["type"]):
                    source.replace(expr, variable)
                    break
            else:
                raise ValueError("Output is incompatible or not available at this point")
        else:
            target = edit["target"]
            check(target in port.get("insertions", []), expr, "incompatible insertion")
            source.insert(graph.statements[key], expr, target, graph.options[target])
            return graph.options[target]
    else:
        raise ValueError("Unknown edit operation")


def _apply(text, edit, bindings, project_nodes):
    if generated_binding(text):
        raise ValueError("Generated C++ bindings are read-only; rebuild the library")
    _, graphs, catalog = _read(text, bindings, project_nodes)
    if edit["op"] in ("graph_signature", "graph_add", "graph_delete"):
        result = apply_signature_edit(text, edit, catalog, graphs)
        _read(result, bindings, project_nodes)
        return result
    source = _Source(text)
    if edit["op"] == "default":
        fn = catalog[edit["node"]]
        if fn.binding:
            raise ValueError("Imported defaults are read-only here; edit the call or node source")
        key = edit["param"]
        source.parameter(fn.defaults[key], edit["value"], fn.inputs[key], fn.hints.get(key, {}))
    else:
        target = _apply_graph(source, graphs[edit["graph"]], edit)
        if target and target.shared:
            source.import_node(ast.parse(text), target)
    result = source.data.decode("utf-8")
    _read(result, bindings, project_nodes)
    return result


def edit_source(text, edit, *, bindings=None, project_nodes=None):
    """Apply one checked edit against this exact snapshot, preserving other bytes."""
    try:
        return _apply(text, edit, bindings, project_nodes)
    except (KeyError, StopIteration) as exc:
        raise ValueError("Unknown or non-editable graph, node or port") from exc
    except _INVALID as exc:
        raise ValueError(str(exc)) from exc
