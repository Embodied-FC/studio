"""Static adapter for the Booster 3v3 Player.attack skill."""

import ast
import sys


GRAPH = "Player.attack"
_PARAMS = {
    "KICK_ENTER_M": ("hysteresis", "进入踢球"),
    "KICK_EXIT_M": ("hysteresis", "退出踢球"),
    "CHASE_BEHIND_M": ("chase", "球后偏移"),
}


def _parse(text, filename):
    try:
        return ast.parse(text, filename=filename)
    except SyntaxError as error:
        raise ValueError(f"{filename}:{error.lineno}: {error.msg}") from error


def _only(items, name):
    if len(items) != 1:
        raise ValueError(f"Expected exactly one {name}, found {len(items)}")
    return items[0]


def _check_body(body, patterns, locations):
    """Match both arms, not just the presence of a few familiar calls."""
    if len(body) != len(patterns):
        raise ValueError(f"Unsupported {GRAPH} control flow")
    for statement, (key, pattern, *arms) in zip(body, patterns):
        if arms and isinstance(statement, ast.If):
            expected = ast.parse(pattern, mode="eval").body
            actual = statement.test
            _check_body(statement.body, arms[0], locations)
            _check_body(statement.orelse, arms[1] if len(arms) > 1 else [], locations)
        elif not arms:
            actual = statement
            expected = ast.parse(pattern).body[0]
        else:
            raise ValueError(f"Unsupported {GRAPH} branch at player.py:{statement.lineno}")
        if ast.dump(actual) != ast.dump(expected):
            raise ValueError(f"Unsupported {GRAPH} statement at player.py:{statement.lineno}")
        if key:
            locations[key] = statement.lineno


def _check_bindings(module, names, allowed_import=None):
    for item in ast.walk(module):
        if isinstance(item, ast.alias) and item is not allowed_import:
            if (item.asname or item.name.split(".")[0]) in names or item.name == "*":
                raise ValueError(f"Unsupported shadowing import: {item.name}")
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and item.name in _PARAMS:
            raise ValueError(f"Unsupported parameter redefinition: {item.name}")


def _attack_locations(player_text):
    module = _parse(player_text, "player.py")
    imports = [s for s in module.body if isinstance(s, ast.ImportFrom)
               and s.level == 1 and s.module == "param" and s.names[0].name == "*"]
    param_import = _only(imports, "from .param import *")
    protected = {*_PARAMS, "Player", "attack"}
    _check_bindings(module, protected, param_import.names[0])
    for item in ast.walk(module):
        if isinstance(item, (ast.Name, ast.Attribute)) and isinstance(item.ctx, (ast.Store, ast.Del)):
            if (isinstance(item, ast.Name) and item.id in protected
                    or isinstance(item, ast.Attribute) and item.attr == "attack"):
                raise ValueError(f"Unsupported player.py rebinding at line {item.lineno}")
    player = _only([s for s in module.body if isinstance(s, ast.ClassDef)
                    and s.name == "Player"], "Player class")
    attack = _only([s for s in player.body if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef))
                    and s.name == "attack"], GRAPH)
    args = attack.args
    if (not isinstance(attack, ast.FunctionDef) or attack.decorator_list
            or [a.arg for a in args.args] != ["self", "kick_target"]
            or args.vararg or args.kwarg or args.kwonlyargs or args.posonlyargs
            or len(args.defaults) != 1 or not isinstance(args.defaults[0], ast.Constant)
            or args.defaults[0].value is not None):
        raise ValueError(f"Unsupported {GRAPH} signature")
    locations = {"entry": attack.lineno}
    body = attack.body[1:] if ast.get_docstring(attack) is not None else attack.body
    _check_body(body, [
        (None, "ctx = self.context"),
        (None, "pose = self.pose"),
        (None, "ball = ctx.ball if ctx is not None else None"),
        ("valid", "ctx is None or ball is None or pose is None", [
            ("stopMissing", "self.stop()"), (None, "return"),
        ]),
        ("target", "kick_target is None", [(None, "kick_target = opponent_goal(ctx)")]),
        ("distance", "d = dist(pose.x, pose.y, ball.x, ball.y)"),
        ("hysteresis", "self._kicking = d <= (KICK_EXIT_M if self._kicking else KICK_ENTER_M)"),
        ("decision", "self._kicking", [
            ("plan", "kick_plan = self.plan_kick()"),
            ("planned", "kick_plan is None", [
                ("stopNoPlan", "self.stop()"), (None, "return"),
            ]),
            (None, "kick_direction, kick_power = kick_plan"),
            ("kick", "self.kick(kick_direction, kick_power)"),
        ], [
            ("release", "self.release_kick()"),
            ("chase", "self.walk_to(_behind_ball(ball.x, ball.y, kick_target, CHASE_BEHIND_M))"),
        ]),
    ], locations)
    return locations


def _number(value, name):
    if type(value) is int and abs(value) >= 2**53:
        raise ValueError(f"{name} outside the exact editor range")
    if type(value) not in (int, float) or not 0 <= value <= sys.float_info.max:
        raise ValueError(f"{name} must be a finite nonnegative number")
    return value


def _parameters(param_text):
    module = _parse(param_text, "param.py")
    _check_bindings(module, _PARAMS)
    constants = {}
    for name in _PARAMS:
        targets = [s for s in ast.walk(module) if isinstance(s, ast.Name)
                   and s.id == name and isinstance(s.ctx, (ast.Store, ast.Del))]
        target = _only(targets, f"assignment to {name} in param.py")
        assignment = _only([s for s in module.body if isinstance(s, ast.Assign)
                            and s.targets == [target]], f"top-level assignment to {name}")
        if not isinstance(assignment.value, ast.Constant):
            raise ValueError(f"{name} must be a numeric literal")
        _number(assignment.value.value, name)
        constants[name] = assignment.value
    if not 0 < constants["KICK_ENTER_M"].value < constants["KICK_EXIT_M"].value:
        raise ValueError("Expected 0 < KICK_ENTER_M < KICK_EXIT_M")
    return constants


def inspect_source(player_text, param_text):
    lines = _attack_locations(player_text)
    constants = _parameters(param_text)
    nodes = {}
    links = []

    def node(key, label, kind, detail):
        nodes[key] = dict(id=key, label=label, kind=kind, line=lines[key], detail=detail,
                          params=[], inputs=[], outputs=[])

    def link(src, dst, pin="out", label="", kind="exec"):
        target = "in" if kind == "exec" else pin
        nodes[src]["outputs"].append(dict(id=pin, label=label, type=kind))
        nodes[dst]["inputs"].append(dict(id=target, label="" if kind == "exec" else label, type=kind))
        links.append([src, pin, dst, target])

    node("entry", GRAPH, "Entry", "attack(kick_target=None)")
    node("valid", "观测完整？", "Branch", "检查 context、ball 和 pose。")
    node("stopMissing", "缺少观测 · stop", "Action", "停止并返回。")
    node("target", "确定追球方向", "Value", "未指定 kick_target 时使用 opponent_goal(ctx)。")
    node("distance", "计算球距", "Value", "dist(pose.x, pose.y, ball.x, ball.y)")
    node("hysteresis", "进入或保持踢球？", "Branch",
         "上帧正在踢球时用退出阈值，否则用进入阈值。球距小于等于阈值时进入踢球分支。")
    node("plan", "plan_kick 有方案？", "Branch", "plan_kick() 返回方向和力度，或 None。")
    node("stopNoPlan", "无方案 · stop", "Action", "停止并返回。")
    node("kick", "发起踢球 · kick", "Action", "kick(kick_direction, kick_power)")
    node("release", "结束踢球 · release_kick", "Action", "release_kick()")
    node("chase", "追到球后 · walk_to", "Action", "沿目标方向向球后偏移，再调用 walk_to。")
    link("entry", "valid")
    link("valid", "target", "yes", "是")
    link("valid", "stopMissing", "no", "否")
    link("target", "distance")
    link("distance", "hysteresis")
    link("distance", "hysteresis", "d", "球距 (m)", "float")
    link("hysteresis", "plan", "yes", "是")
    link("hysteresis", "release", "no", "否")
    link("plan", "kick", "yes", "是")
    link("plan", "stopNoPlan", "no", "否")
    link("plan", "kick", "kick_direction", "方向 (rad)", "float")
    link("plan", "kick", "kick_power", "力度", "float")
    link("release", "chase")
    for name, (key, label) in _PARAMS.items():
        value = constants[name]
        nodes[key]["params"].append(dict(id=name, label=label, value=value.value,
                                         min=0, step=0.01, unit="m", line=value.lineno))
    return dict(entry=GRAPH, graphs=[dict(id=GRAPH, kind="Skill", nodes=list(nodes.values()), links=links)])


def edit_source(player_text, param_text, edit):
    """Return the candidate param.py, retaining UTF-8 offsets, comments and EOLs."""
    _attack_locations(player_text)
    constants = _parameters(param_text)
    name = edit.get("param") if isinstance(edit, dict) else None
    if (not isinstance(name, str) or name not in _PARAMS or edit.get("op") != "param"
            or edit.get("graph") != GRAPH or edit.get("node") != _PARAMS[name][0]):
        raise ValueError(f"Unsupported {GRAPH} edit")
    value = _number(edit.get("value"), name)
    literal = constants[name]
    lines = param_text.encode("utf-8").splitlines(keepends=True)
    index = literal.lineno - 1
    line = lines[index]
    lines[index] = line[:literal.col_offset] + repr(value).encode() + line[literal.end_col_offset:]
    updated = b"".join(lines).decode("utf-8")
    _parameters(updated)
    return updated
