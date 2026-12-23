"""Plan and apply local edits for standalone graph calls."""

import ast
from io import StringIO
from keyword import iskeyword
import re
import tokenize
from unicodedata import normalize

from ._definitions import compatible, literal, validate


_PRIMITIVES = {"bool", "float", "int", "str"}
_NEWLINE = re.compile(rb"\r\n?|\n")
_IMPORT_COMMA = re.compile(rb"((?:[ \t\r\n]|#[^\r\n]*(?:\r\n?|\n)|\\(?:\r\n?|\n))*),")


def _identifier(name):
    # Python accepts a non-ASCII spelling that normalizes to a keyword.
    return chr(ord(name[0]) + 0xfee0) + name[1:] if iskeyword(name) else name


def describe_calls(graph):
    """Expose placements alongside the statement's incoming variables."""
    for key, env in graph.statement_envs.items():
        stmt = graph.statements[key]
        if not graph.can_insert_before(stmt):
            continue
        targets = {
            name: item for name, item in graph.options.items()
            if name not in env and graph.graph.fn.name not in item.reaches
            and all(dtype in _PRIMITIVES or param in item.defaults
                    or any(compatible(src[2], dtype) for src in env.values())
                    for param, dtype in item.inputs.items())
        }
        if not targets:
            continue
        ports = []
        for port in graph.nodes[key]["inputs"]:
            expr = graph.arguments.get((key, port["id"]))
            if expr and expr.lineno == expr.end_lineno and any(
                target.output != "None" and compatible(target.output, port["type"])
                for target in targets.values()
            ):
                ports.append(port["id"])
        graph.nodes[key]["placement"] = {
            "variables": [{"name": name, "source": src, "output": output, "type": dtype}
                          for name, (src, output, dtype) in env.items()],
            "targets": list(targets),
            "ports": ports,
        }
    _describe_deletions(graph)


def place_call(source, graph, edit):
    key, target = edit["node"], edit["target"]
    node = graph.nodes[key]
    placement = node.get("placement", {})
    if target not in placement.get("targets", ()):
        raise ValueError("Call is not available at this placement")
    item = graph.options[target]
    env = graph.statement_envs[key]
    args = edit.get("args", {})
    if not isinstance(args, dict) or args.keys() - item.inputs.keys():
        raise ValueError("Unknown call arguments")
    parts = []
    for name, dtype in item.inputs.items():
        if name not in args:
            if name not in item.defaults:
                raise ValueError(f"Missing argument {name}")
            continue
        arg = args[name]
        if isinstance(arg, dict) and arg.keys() == {"variable"}:
            var = arg["variable"]
            if not isinstance(var, str) or var not in env or not compatible(env[var][2], dtype):
                raise ValueError(f"Variable for {name} is incompatible or not available")
            value = _identifier(var)
        elif isinstance(arg, dict) and arg.keys() == {"value"}:
            value = arg["value"]
            validate(value, dtype, item.hints.get(name, {}))
            value = repr(value)
        else:
            raise ValueError(f"Expected a variable or literal for {name}")
        parts.append(f"{_identifier(name)}={value}")

    port = edit.get("port")
    expr = None
    if port is not None:
        if port not in placement["ports"]:
            raise ValueError("Call output cannot be connected to that port")
        dtype = next(p["type"] for p in node["inputs"] if p["id"] == port)
        if item.output == "None" or not compatible(item.output, dtype):
            raise ValueError("Call output is incompatible with the destination port")
        expr = graph.arguments[key, port]

    line = f"{_identifier(target)}({', '.join(parts)})"
    if item.output != "None":
        result = target + "_result"
        normalized = normalize("NFKC", source.data.decode("utf-8"))
        while result in normalized:
            result += "_"
        line = f"{result} = {line}"
        if expr is not None:
            source.replace(expr, result)
    stmt = graph.statements[key]
    start = source.lines[stmt.lineno - 1]
    indent = source.data[start:start + stmt.col_offset]
    ending = _NEWLINE.search(source.data, start) or _NEWLINE.search(source.data)
    source.data = (source.data[:start] + indent + line.encode()
                   + (ending.group() if ending else b"\n") + source.data[start:])
    return item


def _describe_deletions(graph):
    parents = {}
    blocks = [(graph.graph.fn.body, "return")]
    while blocks:
        block, stub = blocks.pop()
        for stmt in block:
            parents[stmt] = stub if len(block) == 1 else ""
            if isinstance(stmt, ast.If):
                blocks.extend(((stmt.body, "pass"), (stmt.orelse, "pass")))

    consumers = {}
    for site, arg in graph.arguments.items():
        if isinstance(arg, ast.Name):
            src = graph.variables[site][arg.id][0]
            consumers.setdefault(src, []).append((site, arg))

    graph.call_deletions = {}
    for key in graph.calls:
        stmt = graph.statements[key]
        if not isinstance(stmt, (ast.Assign, ast.AnnAssign, ast.Expr)) or not graph.is_standalone(stmt):
            continue
        stub = parents[stmt]
        # A docstring may be the sole remaining statement of a graph.
        if not stub and stmt in graph.graph.fn.body and len(graph.graph.fn.body) == 2:
            if ast.get_docstring(graph.graph.fn) is not None:
                stub = "return"
        uses = consumers.get(key, ())
        if uses:
            bypass = _bypass(graph, key, uses)
            if bypass is None:
                continue
            value, rewrites = bypass
        else:
            value, rewrites = "", []
        graph.nodes[key]["deletable"] = True
        graph.call_deletions[key] = (value, rewrites, stub)


def _bypass(graph, key, uses):
    node = graph.nodes[key]
    target = graph.catalog[node["function"]]
    first = next(iter(target.inputs), None)
    expr = graph.arguments.get((key, first), target.defaults.get(first))
    if expr is None:
        return None
    if isinstance(expr, ast.Name):
        reaching = graph.variables[key, first][expr.id]
        same_name = expr.id == node["detail"]
        value = _identifier(expr.id)
    else:
        primitive = literal(expr)
        same_name = False
        value = repr(primitive)
        reaching = None
    for site, _ in uses:
        dst, port = site
        other = graph.nodes[dst]
        dtype = next(p["type"] for p in other["inputs"] if p["id"] == port)
        if reaching:
            if not compatible(reaching[2], dtype) or (
                not same_name and graph.variables[site].get(expr.id) != reaching
            ):
                return None
        else:
            hints = graph.catalog[other["function"]].hints.get(port, {}) if "function" in other else {}
            try:
                validate(primitive, dtype, hints)
            except ValueError:
                return None
    return value, [] if same_name else [expr for _, expr in uses]


def delete_call(source, graph, key):
    if key not in graph.call_deletions:
        raise ValueError("Node cannot be deleted without breaking its data links")
    value, uses, stub = graph.call_deletions[key]
    stmt = graph.statements[key]
    if stub:
        for expr in sorted(uses, key=lambda expr: (expr.lineno, expr.col_offset), reverse=True):
            source.replace(expr, value)
        source.replace(stmt, stub)
    else:
        source.delete(stmt, value, uses)
    item = graph.catalog[graph.nodes[key]["function"]]
    if item.binding:
        _drop_import(source, item.binding, item.fn.name)


def _drop_import(source, module, name):
    updated = type(source)(source.data.decode("utf-8"))
    text = updated.data.decode("utf-8")
    tree = ast.parse(text)
    quoted_name = re.compile(rf"(?<!\w){re.escape(name)}(?!\w)")
    # Ordinary node bodies, annotations and explicit string exports can also use the import.
    if any((isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id == name)
           or (isinstance(n, ast.Constant) and isinstance(n.value, str)
               and quoted_name.search(n.value)) for n in ast.walk(tree)):
        return

    def offset(line, col=0):
        return updated.lines[line - 1] + col

    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom) or stmt.module != module or stmt.level:
            continue
        for index, alias in enumerate(stmt.names):
            if alias.name == name and not alias.asname:
                break
        else:
            continue
        if len(stmt.names) == 1:
            start, end = offset(stmt.lineno), offset(stmt.end_lineno + 1) if (
                stmt.end_lineno < len(updated.lines)) else len(updated.data)
            first, last = offset(stmt.lineno, stmt.col_offset), offset(stmt.end_lineno, stmt.end_col_offset)
            prefix, suffix = updated.data[start:first], updated.data[last:end]
            after = re.match(rb"[ \t]*;[ \t]*(?=[^#\r\n \t])", suffix)
            before = re.search(rb";[ \t]*$", prefix)
            if after:
                start, replacement = first, suffix[after.end():]
            elif before:
                start, replacement = start + before.start(), suffix
            else:
                ending = _NEWLINE.search(updated.data, start)
                newline = ending.group() if ending else b"\n"
                # Preserve comments on a parenthesized import, including its trailing comment.
                chunk = _NEWLINE.sub(b"\n", updated.data[start:end]).decode()
                comments = [t.string.encode() for t in tokenize.generate_tokens(StringIO(chunk).readline)
                            if t.type == tokenize.COMMENT]
                replacement = b"".join(comment + newline for comment in comments)
            source.data = updated.data[:start] + replacement + updated.data[end:]
        else:
            start, end = offset(alias.lineno, alias.col_offset), offset(alias.end_lineno, alias.end_col_offset)
            if index + 1 < len(stmt.names):
                following = stmt.names[index + 1]
                neighbor = offset(following.lineno, following.col_offset)
                comma = _IMPORT_COMMA.match(updated.data, end, neighbor)
                if comma is None:
                    return
                gap = comma.group(1) + updated.data[comma.end():neighbor]
                replacement = gap if gap.strip(b" \t") else b""
                source.data = updated.data[:start] + replacement + updated.data[neighbor:]
            else:
                previous = stmt.names[index - 1]
                neighbor = offset(previous.end_lineno, previous.end_col_offset)
                comma = _IMPORT_COMMA.match(updated.data, neighbor, start)
                if comma is None:
                    return
                gap = comma.group(1) + updated.data[comma.end():start]
                trailing = _IMPORT_COMMA.match(updated.data, end, offset(stmt.end_lineno, stmt.end_col_offset))
                if trailing is not None:
                    gap += trailing.group(1)
                    end = trailing.end()
                replacement = gap if gap.strip(b" \t") else b""
                source.data = updated.data[:neighbor] + replacement + updated.data[end:]
        return
