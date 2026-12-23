"""Project statements and their reaching definitions onto typed pins."""

import ast

from ._definitions import check, compatible, literal, pin, validate


DATA_ROLES = ("function", "pure", "condition", "scorer")
COMPARISONS = {ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=",
               ast.Eq: "==", ast.NotEq: "!="}
BRANCH_TYPES = ("float", "int", "bool", "str")


def _operand(expr):
    if isinstance(expr, ast.Name):
        return {"variable": expr.id}
    return {"value": literal(expr)}


def _arguments(definition, call):
    args = definition.fn.args
    check(len(call.args) <= len(args.args), call, "too many positional arguments")
    values = {arg.arg: value for arg, value in zip(args.args, call.args)}
    for keyword in call.keywords:
        check(keyword.arg in definition.inputs and keyword.arg not in values, keyword,
              "unknown or duplicate keyword")
        values[keyword.arg] = keyword.value
    for key, dtype in definition.inputs.items():
        expr = values.get(key, definition.defaults.get(key))
        check(expr is not None, call, f"missing argument {key}")
        yield key, dtype, expr, key in values


class Projection:
    def __init__(self, graph, catalog, lines, shared):
        self.graph = graph
        self.catalog = catalog
        self.options = {**catalog, **shared}
        self.lines = lines
        self.nodes = {}
        self.links = []
        self.arguments = {}
        self.calls = {}
        self.variables = {}
        self.statements = {}
        self.statement_envs = {}

    def add(self, kind, label, expr, flow):
        key = "entry" if kind == "Entry" else f"{kind.lower()}:{expr.lineno}"
        if kind == "Graph":
            key = f"call:{expr.lineno}"
        check(key not in self.nodes, expr, "put each call on its own line")
        node = {"id": key, "kind": kind, "label": label, "line": expr.lineno,
                "inputs": [], "outputs": [], "params": []}
        if kind in ("Entry", "Branch", "Return"):
            node["provider"] = "builtin"
        self.nodes[key] = node
        if flow:
            node["inputs"].append(pin("in", "exec"))
            for src, port in flow:
                self.links.append([src, port, key, "in"])
        if kind != "Return":
            for port in (("true", "false") if kind == "Branch" else ("next",)):
                node["outputs"].append(pin(port, "exec"))
        return node

    def argument(self, node, key, dtype, expr, env, hints=None, explicit=True):
        hints = hints or {}
        port = pin(key, dtype)
        node["inputs"].append(port)
        if explicit:
            self.arguments[node["id"], key] = expr
            self.variables[node["id"], key] = env.copy()
            if expr.lineno == expr.end_lineno:
                port["sources"] = [[src, output, name]
                                   for name, (src, output, actual) in env.items()
                                   if compatible(actual, dtype)]
        if explicit and isinstance(expr, ast.Name):
            check(expr.id in env, expr, f"unknown variable {expr.id}")
            source, output, actual = env[expr.id]
            check(compatible(actual, dtype), expr, f"expected {dtype}, found {actual}")
            self.links.append([source, output, node["id"], key])
            stmt = self.statements.get(node["id"])
            if stmt and expr.lineno == expr.end_lineno and self.can_insert_before(stmt):
                port["insertions"] = [
                    name for name, item in self.options.items()
                    if item.kind == "Node" and item.inputs
                    and item.role in DATA_ROLES
                    and all(k in item.defaults for k in list(item.inputs)[1:])
                    and self.graph.fn.name not in item.reaches
                    and compatible(actual, next(iter(item.inputs.values())))
                    and compatible(item.output, dtype)
                ]
        else:
            value = literal(expr)
            validate(value, dtype, hints)
            editable = explicit and expr.lineno == expr.end_lineno
            node["params"].append({"id": key, "label": key, "value": value,
                                   "editable": editable, **hints})
        return port

    def can_insert_before(self, stmt):
        # An assignment between `if` and `elif` breaks the chain and its short circuit.
        line = self.lines[stmt.lineno - 1]
        return not line[:stmt.col_offset].strip() and not line[stmt.col_offset:].startswith(b"elif")

    def is_standalone(self, stmt):
        if stmt.lineno != stmt.end_lineno or not self.can_insert_before(stmt):
            return False
        suffix = self.lines[stmt.lineno - 1][stmt.end_col_offset:].strip()
        return not suffix or suffix.startswith(b"#")

    def branch_options(self, env):
        return {
            "variables": [[name, dtype] for name, (_, _, dtype) in env.items() if dtype in BRANCH_TYPES],
            "calls": [
                {"id": name, "label": item.label, "inputs": [
                    {"id": key, "type": dtype, **({"value": literal(item.defaults[key])}
                     if key in item.defaults else {})}
                    for key, dtype in item.inputs.items()
                ]}
                for name, item in self.options.items()
                if item.kind == "Node" and item.role in DATA_ROLES and item.output == "bool"
                and name not in env and self.graph.fn.name not in item.reaches
                and all(dtype in BRANCH_TYPES for dtype in item.inputs.values())
            ],
        }

    def branch_suites(self, stmt, siblings):
        if not self.can_insert_before(stmt) or stmt.test.end_lineno != stmt.lineno:
            return []
        suffix = self.lines[stmt.lineno - 1][stmt.test.end_col_offset:]
        if not suffix.partition(b"#")[0].strip().endswith(b":"):
            return []
        if any(s.lineno == stmt.lineno for s in (*stmt.body, *stmt.orelse)):
            return []
        if stmt.orelse:
            first = stmt.orelse[0]
            if first.col_offset <= stmt.col_offset:
                return []  # `elif` may be edited in place but cannot be unwrapped.
            if not any(line.partition(b"#")[0].strip().endswith(b":")
                       and line.partition(b"#")[0].strip()[:-1].strip() == b"else"
                       for line in self.lines[stmt.body[-1].end_lineno:first.lineno - 1]):
                return []
        return [side for side, body in (("true", stmt.body), ("false", stmt.orelse))
                if (body or len(siblings) > 1)
                and (not body or body[0].col_offset > stmt.col_offset)
                and not any(isinstance(x, ast.Constant) and x.lineno != x.end_lineno
                            for sibling in body for x in ast.walk(sibling))]

    def call(self, stmt, expr, flow, env):
        check(isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name), expr,
              "expected a direct call to a decorated function")
        name = expr.func.id
        check(name in self.catalog and name not in env, expr, f"unknown call {name}")
        target = self.catalog[name]
        kind = "Call" if target.kind == "Node" else "Graph"
        node = self.add(kind, target.label, expr, flow)
        key = node["id"]
        self.calls[key] = expr
        self.statements[key] = stmt
        self.statement_envs[key] = env.copy()
        if kind == "Call":
            node["role"] = target.role
        node.update(function=name, detail=target.category, category=target.category, provider=target.provider, replacements=[
            other for other, item in self.options.items()
            if other != name and item.kind == target.kind and item.output == target.output
            and item.role == target.role
            and self.graph.fn.name not in item.reaches
            and list(item.inputs.items()) == list(target.inputs.items())
            and len(item.fn.args.args) == len(target.fn.args.args)
        ])
        if kind == "Graph":
            node["ref"] = name
        if target.binding:
            node.update(binding=target.binding, definitionLine=target.fn.lineno)
            if target.native:
                node["native"] = True
        for arg, dtype, value, explicit in _arguments(target, expr):
            self.argument(node, arg, dtype, value, env, target.hints.get(arg), explicit)
        if target.output != "None":
            node["outputs"].append(pin("result", target.output))
        return [(key, "next")], (key, "result", target.output)

    def condition(self, stmt, flow, env):
        test = stmt.test
        negate = isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not)
        if negate:
            test = test.operand
        result = None
        if isinstance(test, ast.Call):
            flow, result = self.call(stmt, test, flow, env)
            check(result[2] == "bool", test, "expected a boolean condition")
        node = self.add("Branch", "If", stmt, flow)
        self.statements[node["id"]] = stmt
        self.statement_envs[node["id"]] = env.copy()
        node["detail"] = ast.unparse(stmt.test)
        if stmt.test.lineno == stmt.test.end_lineno:
            node["branchOptions"] = self.branch_options(env)
        if result:
            node["inputs"].append(pin("condition", "bool"))
            self.links.append([result[0], result[1], node["id"], "condition"])
            if "branchOptions" in node and any(c["id"] == test.func.id for c in node["branchOptions"]["calls"]):
                node["branchCondition"] = {"kind": "call", "target": test.func.id, "negate": negate,
                    "args": {key: _operand(value) for key, _, value, explicit
                             in _arguments(self.catalog[test.func.id], test) if explicit}}
        elif isinstance(test, ast.Compare):
            check(len(test.ops) == 1 and type(test.ops[0]) in COMPARISONS, test, "expected one comparison")
            left, right = test.left, test.comparators[0]
            if "branchOptions" in node:
                node["branchCondition"] = {"kind": "compare", "left": _operand(left),
                                           "operator": COMPARISONS[type(test.ops[0])], "right": _operand(right)}
                if negate:
                    node["branchCondition"]["negate"] = True
            for name, arg in (("left", left), ("right", right)):
                if isinstance(arg, ast.Name):
                    check(arg.id in env, arg, f"unknown variable {arg.id}")
                    dtype = env[arg.id][2]
                else:
                    dtype = type(literal(arg)).__name__
                self.argument(node, name, dtype, arg, env)
        else:
            self.argument(node, "condition", "bool", test, env)
            if "branchOptions" in node:
                node["branchCondition"] = {"kind": "bool", "value": _operand(test), "negate": negate}
        return node["id"]

    def block(self, statements, flow, env):
        for index, stmt in enumerate(statements):
            check(flow, stmt, "unreachable statement")
            if isinstance(stmt, ast.If):
                branch = self.condition(stmt, flow, env)
                yes, left = self.block(stmt.body, [(branch, "true")], env.copy())
                no, right = self.block(stmt.orelse, [(branch, "false")], env.copy())
                sides = self.branch_suites(stmt, statements)
                if index + 1 < len(statements):
                    sides = [side for side in sides if (yes if side == "true" else no)]
                if sides:
                    self.nodes[branch]["branchKeep"] = sides
                flow = yes + no
                # A variable is usable after a merge only with a single reaching definition.
                if yes and no:
                    env = {k: v for k, v in left.items() if right.get(k) == v}
                else:
                    env = left if yes else right
            elif isinstance(stmt, ast.Return):
                value = stmt.value
                result = None
                if isinstance(value, ast.Call):
                    flow, result = self.call(stmt, value, flow, env)
                node = self.add("Return", "Return", stmt, flow)
                self.statements[node["id"]] = stmt
                self.statement_envs[node["id"]] = env.copy()
                if result:
                    check(compatible(result[2], self.graph.output), stmt, "wrong return type")
                    if result[2] != "None":
                        node["inputs"].append(pin("value", self.graph.output))
                        self.links.append([result[0], result[1], node["id"], "value"])
                elif value is not None:
                    self.argument(node, "value", self.graph.output, value, env)
                    if self.graph.output in BRANCH_TYPES and self.is_standalone(stmt):
                        node["branchOptions"] = self.branch_options(env)
                        node["branchOptions"]["returnType"] = self.graph.output
                        node["branchable"] = True
                else:
                    check(self.graph.output == "None", stmt, "missing return value")
                flow = []
            elif isinstance(stmt, (ast.Assign, ast.AnnAssign, ast.Expr)):
                check(stmt.value is not None, stmt, "expected a call")
                flow, result = self.call(stmt, stmt.value, flow, env)
                if not isinstance(stmt, ast.Expr):
                    targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
                    check(len(targets) == 1 and isinstance(targets[0], ast.Name), stmt,
                          "expected one variable")
                    name = targets[0].id
                    check(name not in self.catalog, stmt, "assignment shadows a decorated function")
                    env[name] = result
                    self.nodes[result[0]]["detail"] = name
            elif not isinstance(stmt, ast.Pass):
                check(False, stmt, f"unsupported graph statement: {type(stmt).__name__}")
        return flow, env

    def project(self):
        graph = self.graph
        entry = self.add("Entry", graph.label, graph.fn, [])
        env = {}
        for name, dtype in graph.inputs.items():
            check(name not in self.catalog, graph.fn, "argument shadows a decorated function")
            entry["outputs"].append(pin(name, dtype))
            env[name] = ("entry", name, dtype)
        body = graph.fn.body
        if ast.get_docstring(graph.fn) is not None:
            body = body[1:]
        flow, _ = self.block(body, [("entry", "next")], env)
        check(not flow or graph.output == "None", graph.fn, "missing return path")
        return {"id": graph.fn.name, "kind": graph.kind, "label": graph.label,
                "nodes": list(self.nodes.values()), "links": self.links}
