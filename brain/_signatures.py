"""Source-preserving edits for authored graph declarations."""

import ast
from io import StringIO
from keyword import iskeyword
import re
import tokenize
from unicodedata import normalize

from ._definitions import KINDS, literal, validate


_DECORATORS = {kind: name for name, kind in KINDS.items() if kind != "Node"}
_SCALARS = {"bool": False, "int": 0, "float": 0.0, "str": ""}
_SKIP = {tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE, tokenize.INDENT,
         tokenize.DEDENT, tokenize.ENDMARKER}
_MISSING = object()


def graph_signature(item):
    return {
        "name": item.fn.name,
        "kind": item.kind,
        "pilot": item.pilot,
        "inputs": [
            {"name": name, "type": dtype,
             **({"default": literal(item.defaults[name])} if name in item.defaults else {})}
            for name, dtype in item.inputs.items()
        ],
        "output": item.output,
    }


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _identifier(name):
    _require(isinstance(name, str) and name.isascii() and name.isidentifier()
             and not iskeyword(name) and name != "next" and len(name) <= 128,
             "Expected an ASCII identifier other than 'next'")
    return name


def _mentions(tree, name):
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == name:
            yield node
        elif isinstance(node, ast.alias) and (node.asname or node.name.split(".")[0]) == name:
            yield node
        elif isinstance(node, ast.arg) and node.arg == name:
            yield node
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
                               ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and node.name == name:
            yield node
        elif isinstance(node, ast.MatchMapping) and node.rest == name:
            yield node
        elif isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
            yield node


class _Edit:
    def __init__(self, text):
        self.raw = text.encode("utf-8")
        self.lines = [0] + [m.end() for m in re.finditer(rb"\r\n?|\n", self.raw)]
        match = re.search(rb"\r\n?|\n", self.raw)
        self.newline = match.group().decode() if match else "\n"
        self.replacements = []
        self.tokens = list(tokenize.generate_tokens(StringIO(text, newline=None).readline))

    def offset(self, loc):
        line, column = loc
        if line > len(self.lines):
            return len(self.raw)
        start = self.lines[line - 1]
        end = self.lines[line] if line < len(self.lines) else len(self.raw)
        return start + len(self.raw[start:end].decode()[:column].encode())

    def span(self, node):
        return (self.lines[node.lineno - 1] + node.col_offset,
                self.lines[node.end_lineno - 1] + node.end_col_offset)

    def token_span(self, token):
        return self.offset(token.start), self.offset(token.end)

    def edit(self, start, end, value):
        self.replacements.append((start, end, value.encode()))

    def replace(self, node, value):
        self.edit(*self.span(node), value)

    def rewrite(self, start, end, value=""):
        _require(not any(t.type == tokenize.COMMENT and start <= self.offset(t.start) < end
                         for t in self.tokens),
                 "Cannot remove an expression with embedded comments")
        self.edit(start, end, value)

    def result(self):
        data = self.raw
        previous = len(data)
        for start, end, value in sorted(self.replacements, key=lambda edit: edit[:2], reverse=True):
            _require(end <= previous, "Overlapping signature edits")
            data = data[:start] + value + data[end:]
            previous = start
        return data.decode()

    def at(self, offset, string):
        return next(t for t in self.tokens if t.string == string and self.offset(t.start) >= offset)

    def decorator_start(self, fn):
        # The AST can start a parenthesized expression after the line with its @.
        first = min(self.span(decorator)[0] for decorator in fn.decorator_list)
        marker = next(t for t in reversed(self.tokens)
                      if t.type == tokenize.OP and t.string == "@" and t.start[1] == fn.col_offset
                      and self.offset(t.start) < first)
        return self.lines[marker.start[0] - 1]

    def groups(self, opening):
        """Token groups and following commas at the opening delimiter's depth."""
        groups, current, depth = [], [], 0
        for token in self.tokens[self.tokens.index(opening) + 1:]:
            if token.type in _SKIP:
                continue
            if token.type == tokenize.OP:
                if token.string in ")]}":
                    if depth == 0:
                        if current:
                            groups.append((current, None))
                        return groups
                    depth -= 1
                if token.string in "([{":
                    depth += 1
                if token.string == "," and depth == 0:
                    groups.append((current, token))
                    current = []
                    continue
            current.append(token)
        raise ValueError("Missing closing delimiter")

    def drop_group(self, tokens, comma):
        self.rewrite(self.offset(tokens[0].start), self.offset(tokens[-1].end))
        if comma:
            self.edit(*self.token_span(comma), "")


def _decorator(tree, kind, catalog, *, before=None):
    symbol = _DECORATORS[kind]
    for stmt in tree.body:
        if before is not None and stmt.lineno >= before:
            break
        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                if alias.name == "brain":
                    return f"{alias.asname or 'brain'}.{symbol}", ""
        elif isinstance(stmt, ast.ImportFrom) and stmt.module == "brain" and not stmt.level:
            for alias in stmt.names:
                if alias.name == symbol:
                    return alias.asname or alias.name, ""
    name = "_brain_studio"
    while name in catalog or any(_mentions(tree, name)):
        name += "_"
    return f"{name}.{symbol}", f"import brain as {name}"


def _graph_options(edit, *, kind=None, pilot=False, output=None):
    kind = edit.get("kind", kind)
    pilot = edit.get("pilot", pilot)
    output = edit.get("output", output)
    _require(isinstance(kind, str) and kind in _DECORATORS, "Unknown graph kind")
    _require(type(pilot) is bool, "Pilot must be a boolean")
    _require(isinstance(output, str) and output, "Expected a result type")
    _require(not pilot or output in ("str", "dict"), "Pilot graphs must return str or dict")
    return kind, pilot, output


def _literal_source(value, dtype, hints=None):
    validate(value, dtype, hints or {})
    return repr(float(value)) if dtype == "float" and type(value) is int else repr(value)


def _add(source, tree, edit, catalog):
    name = _identifier(edit["name"])
    _require(name not in catalog and not any(_mentions(tree, name)), f"Name {name!r} is already in use")
    kind, pilot, output = _graph_options(edit, output="None")
    _require(output == "None" or output in _SCALARS, "A new graph must return None or a scalar")
    deco, required_import = _decorator(tree, kind, catalog)
    value = edit.get("returnValue", _SCALARS.get(output))
    if output == "None":
        _require(value is None, "A None graph cannot return a value")
    result = "return" if output == "None" else f"return {_literal_source(value, output)}"
    if pilot and "returnValue" not in edit:
        raise ValueError("Set the initial Pilot action explicitly")
    newline = source.newline
    prefix = newline * (2 if source.raw.endswith((b"\n", b"\r")) else 3) if source.raw else ""
    lines = [f"@{deco}{'(pilot=True)' if pilot else ''}", f"def {name}() -> {output}:", f"    {result}", ""]
    if required_import:
        lines = [required_import, "", "", *lines]
    source.edit(len(source.raw), len(source.raw), prefix + newline.join(lines))


def _delete(source, tree, item):
    fn = item.fn
    _require(not any(source.span(node) != source.span(fn) for node in _mentions(tree, fn.name)
                     if not isinstance(node, ast.arg)), "Graph is still referenced by this file")
    start = source.decorator_start(fn)
    end = source.lines[fn.end_lineno] if fn.end_lineno < len(source.lines) else len(source.raw)
    comments = []
    for token in source.tokens:
        offset = source.offset(token.start)
        if token.type == tokenize.COMMENT and start <= offset < end:
            comments.append(token.line[:len(token.line) - len(token.line.lstrip(" \t"))]
                            + token.string + source.newline)
    source.edit(start, end, "".join(comments))


def _input_edits(source, item, graph, caller_calls, proposed, replace_returns):
    _require(isinstance(proposed, list) and len(proposed) <= 128, "Expected an input list")
    old_names = list(item.inputs)
    previous_index = -1
    names, kept, added = set(), {}, []
    for entry in proposed:
        _require(isinstance(entry, dict), "Expected an input definition")
        original = entry.get("original")
        name = entry["name"]
        if not isinstance(original, str) or original != name:
            name = _identifier(name)
        _require(name not in names, f"Duplicate input name {name!r}")
        names.add(name)
        dtype = entry["type"]
        _require(isinstance(dtype, str) and (dtype in _SCALARS or (
            isinstance(original, str) and dtype == item.inputs.get(original))),
            "Choose a scalar type or retain the original type")
        default = entry.get("default", _MISSING)
        hints = item.hints.get(original, {}) if isinstance(original, str) else {}
        value = _literal_source(default, dtype, hints) if default is not _MISSING else None
        if original is None:
            added.append((name, dtype, value))
        else:
            _require(not added and isinstance(original, str) and original in item.inputs
                     and old_names.index(original) > previous_index,
                     "Existing inputs must keep their order; new inputs go last")
            previous_index = old_names.index(original)
            kept[original] = (name, dtype, value)
        if original != name:
            _require(name not in item.inputs and not any(
                ref for stmt in item.fn.body for ref in _mentions(stmt, name)
            ), f"Input name {name!r} is already in use")

    for site, expr in graph.arguments.items():
        if not isinstance(expr, ast.Name) or expr.id not in item.inputs:
            continue
        if replace_returns and isinstance(graph.statements.get(site[0]), ast.Return):
            continue
        if graph.variables[site][expr.id][:2] != ("entry", expr.id):
            continue
        _require(expr.id in kept, f"Input {expr.id!r} is still connected")
        if kept[expr.id][0] != expr.id:
            source.replace(expr, kept[expr.id][0])

    positional = [arg.arg for arg in item.fn.args.args]
    for call in caller_calls:
        for name in positional[:len(call.args)]:
            _require(name in kept, f"Input {name!r} is still passed positionally")
        for kw in call.keywords:
            _require(kw.arg in kept, f"Input {kw.arg!r} is still passed by name")
            name = kept[kw.arg][0]
            if kw.arg != name:
                start, _ = source.span(kw)
                key = next(t for t in source.tokens if source.offset(t.start) == start)
                source.edit(*source.token_span(key), name)

    fn = item.fn
    actual = {arg.arg: arg for arg in (*fn.args.args, *fn.args.kwonlyargs)}
    by_offset = {source.span(arg)[0]: name for name, arg in actual.items()}
    opening = source.at(source.span(fn)[0], "(")
    groups = source.groups(opening)
    has_kwonly = any(arg.arg in kept for arg in fn.args.kwonlyargs)
    anchor = source.offset(opening.end)
    for tokens, comma in groups:
        name = "*" if tokens[0].string == "*" else by_offset[source.offset(tokens[0].start)]
        if name == "*" and has_kwonly:
            continue
        if name not in kept:
            source.drop_group(tokens, comma)
            continue
        new_name, dtype, default = kept[name]
        arg = actual[name]
        original_default = item.defaults.get(name)
        anchor = source.offset(tokens[-1].end)
        if new_name != name:
            source.edit(*source.token_span(tokens[0]), new_name)
        if dtype != item.inputs[name]:
            source.rewrite(*source.span(arg.annotation), dtype)
        if original_default is not None:
            old_value = literal(original_default)
            if default is None:
                # Only the outer assignment belongs to this input.
                equals = next(t for t in tokens if t.string == "=")
                source.rewrite(source.offset(equals.start), anchor)
            elif dtype != item.inputs[name] or default != _literal_source(old_value, dtype, item.hints.get(name)):
                source.rewrite(*source.span(original_default), default)
        elif default is not None:
            source.edit(anchor, anchor, f" = {default}")
    if added:
        prefix = ", " if kept else ""
        if not has_kwonly:
            prefix += "*, "
        fields = [f"{name}: {dtype}" + (f" = {value}" if value is not None else "")
                  for name, dtype, value in added]
        # Coalesce with a newly inserted default at the same anchor.
        if source.replacements and source.replacements[-1][:2] == (anchor, anchor):
            prefix = source.replacements.pop()[2].decode() + prefix
        source.edit(anchor, anchor, prefix + ", ".join(fields))

    decorator = item.decorator
    if isinstance(decorator, ast.Call):
        params = next((kw.value for kw in decorator.keywords if kw.arg == "params"), None)
        if isinstance(params, ast.Dict):
            groups = source.groups(source.at(source.span(params)[0], "{"))
            for key, (tokens, comma) in zip(params.keys, groups):
                if key.value not in kept:
                    source.drop_group(tokens, comma)
                elif kept[key.value][0] != key.value:
                    source.replace(key, repr(kept[key.value][0]))


def _falls_through(body):
    for stmt in body:
        if isinstance(stmt, ast.Return):
            return False
        if isinstance(stmt, ast.If) and not (_falls_through(stmt.body) or _falls_through(stmt.orelse)):
            return False
    return True


def _return_edits(source, fn, output, value, graph):
    if output == "None":
        _require(value is None, "A None graph cannot return a value")
        replacement = ""
    else:
        _require(output in _SCALARS, "Return constants require a scalar result type")
        replacement = " " + _literal_source(value, output)
    for ret in (stmt for stmt in graph.statements.values() if isinstance(stmt, ast.Return)):
        _require(not isinstance(ret.value, ast.Call), "Cannot replace a call used as a return value")
        start, end = source.span(ret)
        source.rewrite(start + len("return"), end, replacement)
    if replacement and _falls_through(fn.body):
        first = fn.body[0]
        start = source.lines[first.lineno - 1]
        indent = source.raw[start:source.span(first)[0]]
        _require(not indent.strip(), "Cannot add a return to an inline graph body")
        index = source.lines[fn.end_lineno] if fn.end_lineno < len(source.lines) else len(source.raw)
        prefix = "" if source.raw[:index].endswith((b"\n", b"\r")) else source.newline
        source.edit(index, index, f"{prefix}{indent.decode()}return{replacement}{source.newline}")


def _update(source, tree, edit, item, catalog, graphs):
    fn = item.fn
    name = _identifier(edit.get("name", fn.name)) if edit.get("name", fn.name) != fn.name else fn.name
    kind, pilot, output = _graph_options(edit, kind=item.kind, pilot=item.pilot, output=item.output)
    callers = [expr for graph in graphs.values() for expr in graph.calls.values()
               if expr.func.id == fn.name]
    if name != fn.name:
        _require(name not in catalog and not any(_mentions(tree, name)), f"Name {name!r} is already in use")
        direct_refs = {source.span(expr.func) for expr in callers} | {source.span(fn)}
        _require(all(source.span(ref) in direct_refs for ref in _mentions(tree, fn.name)),
                 "Cannot rename a graph referenced outside editable graph calls")
        start = source.span(fn)[0] + len("def")
        token = next(t for t in source.tokens if t.type == tokenize.NAME and source.offset(t.start) >= start)
        _require(normalize("NFKC", token.string) == fn.name, "Cannot locate graph identifier")
        source.edit(*source.token_span(token), name)
        for expr in callers:
            source.replace(expr.func, name)

    decorator = item.decorator
    func = decorator.func if isinstance(decorator, ast.Call) else decorator
    if kind != item.kind:
        deco, required_import = _decorator(tree, kind, catalog, before=decorator.lineno)
        if required_import:
            position = source.decorator_start(fn)
            source.edit(position, position, required_import + source.newline + source.newline)
        source.rewrite(*source.span(func), deco)
    if pilot != item.pilot:
        if isinstance(decorator, ast.Call):
            existing = next((kw.value for kw in decorator.keywords if kw.arg == "pilot"), None)
            if existing is not None:
                source.replace(existing, repr(pilot))
            else:
                open_token = source.at(source.span(func)[1], "(")
                after = source.offset(open_token.end)
                source.edit(after, after, "pilot=True, " if decorator.keywords else "pilot=True")
        else:
            after = source.span(func)[1]
            source.edit(after, after, "(pilot=True)")

    if "inputs" in edit:
        _input_edits(source, item, graphs[fn.name], callers, edit["inputs"], "returnValue" in edit)
    if output != item.output:
        _require(output in ("None", "dict") or output in _SCALARS, "Unsupported result type")
        source.rewrite(*source.span(fn.returns), output)
    if "returnValue" in edit:
        _return_edits(source, fn, output, edit["returnValue"], graphs[fn.name])


def apply_signature_edit(text, edit, catalog, graphs):
    """Return edited text; the caller must re-project before publishing it."""
    source = _Edit(text)
    tree = ast.parse(text)
    op = edit["op"]
    if op == "graph_add":
        _add(source, tree, edit, catalog)
    else:
        item = catalog[edit["graph"]]
        _require(item.kind in _DECORATORS and not item.binding, "Expected a local authored graph")
        if op == "graph_delete":
            _delete(source, tree, item)
        elif op == "graph_signature":
            _update(source, tree, edit, item, catalog, graphs)
        else:
            raise ValueError("Unknown graph declaration edit")
    return source.result()
