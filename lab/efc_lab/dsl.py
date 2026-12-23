"""Declarative Lab recipes and source-preserving edits for the training blueprint.

A recipe is valid Python, but Lab only reads a restricted AST: optional module
text, imports from this module, and a ``TASK = task(...)`` declaration with
registered calls and scalar literals. It never imports or runs a recipe file.
"""

from __future__ import annotations

import ast
import io
import math
import re
import tokenize
from bisect import bisect_right
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, NoReturn


SCHEMA_VERSION = 1
MAX_SOURCE_BYTES = 256 * 1024
_SINGLE = ('command', 'observation', 'action', 'algorithm')
_MANY = {'rewards': 'reward', 'terminations': 'termination'}
_SECTIONS = ('command', 'observation', 'action', 'rewards', 'terminations', 'algorithm')
_FACTORIES = {'task', *_SINGLE, *_MANY.values()}


class DSLError(ValueError):
    """A malformed declaration or edit, with an optional VS Code source range."""

    def __init__(self, message: str, range: dict | None = None):
        super().__init__(message)
        self.message = message
        self.range = range


@dataclass(frozen=True, slots=True)
class NodeSpec:
    kind: str
    params: Mapping[str, int | float]

    def as_dict(self) -> dict:
        return {'kind': self.kind, 'params': dict(self.params)}


@dataclass(frozen=True, slots=True)
class TaskSpec:
    task: str
    name: str
    command: NodeSpec
    observation: NodeSpec
    action: NodeSpec
    rewards: tuple[NodeSpec, ...]
    terminations: tuple[NodeSpec, ...]
    algorithm: NodeSpec

    def as_dict(self) -> dict:
        result = {'schema_version': SCHEMA_VERSION, 'task': self.task, 'name': self.name}
        for section in _SECTIONS:
            nodes = getattr(self, section)
            result[section] = [node.as_dict() for node in nodes] if section in _MANY else nodes.as_dict()
        return result

    @classmethod
    def from_dict(cls, data: Mapping) -> TaskSpec:
        """Load a complete frozen v1 recipe, without relying on source defaults."""
        return _validate(data, frozen=True)


@dataclass(frozen=True)
class _Param:
    default: int | float
    minimum: float
    maximum: float
    integer: bool = False

    def validate(self, value: object) -> int | float:
        if self.integer:
            if type(value) is not int:
                raise ValueError('must be an integer')
        elif type(value) not in (int, float):
            raise ValueError('must be a number')
        if not self.minimum <= value <= self.maximum:
            raise ValueError(f'must be between {self.minimum:g} and {self.maximum:g}')
        return int(value) if self.integer else float(value)


@dataclass(frozen=True)
class _Definition:
    description: str
    params: dict[str, _Param]
    default_enabled: bool = True

    def defaults(self) -> dict[str, int | float]:
        return {name: param.default for name, param in self.params.items()}


def _definition(description, **params):
    return _Definition(description, params)


def _reward(description, weight, *, default_enabled=True, **params):
    return _Definition(description, {'weight': _Param(weight, -1e6, 1e6), **params}, default_enabled)


_PPO = _definition(
    'Stable Baselines3 PPO with an MLP actor and critic.',
    learning_rate=_Param(0.0003, 1e-8, 1.0),
    gamma=_Param(0.99, 0.0, 1.0),
    gae_lambda=_Param(0.95, 0.0, 1.0),
    ent_coef=_Param(0.0, 0.0, 10.0),
    clip_range=_Param(0.2, 1e-6, 1.0),
    n_steps=_Param(256, 2, 65536, integer=True),
    batch_size=_Param(64, 2, 65536, integer=True),
)
_FALL = _definition(
    'End the episode if the T2 base drops or tilts too far.',
    height_ratio=_Param(0.62, 0.01, 1.0),
    min_up_z=_Param(0.5, -1.0, 1.0),
)
_EFFORT = _reward('Mean squared normalized policy action.', -0.003)
_UPRIGHT = _reward(
    'Reward the vertical component of the torso’s up direction.', 0.01, default_enabled=False
)
_CATALOG = {
    't2/walk': {
        'command': {'velocity': _definition(
            'Request a body-frame velocity in m/s and yaw rate in rad/s.',
            forward=_Param(0.65, -1.5, 3.0),
            lateral=_Param(0.0, -1.0, 1.0),
            yaw_rate=_Param(0.0, -2.0, 2.0),
        )},
        'observation': {'walk_v1': _definition('Released 77-value T2 walk observation.')},
        'action': {'walk_residual': _definition(
            'Add normalized joint residuals around the released gait.',
            scale=_Param(0.06, 1e-6, math.pi),
        )},
        'rewards': {
            'forward_progress': _reward('Change in robot world x, in metres.', 3.0),
            'velocity_tracking': _reward(
                'Exponential score for matching the requested planar velocity.', 0.015,
                variance=_Param(0.25, 1e-6, 100.0),
            ),
            'action_effort': _EFFORT,
            'fall': _reward('Apply when the fall termination fires.', -5.0),
            'out_of_bounds': _reward('Apply when the bounds termination fires.', -4.0),
            'finish': _reward('Apply when the finish termination fires.', 5.0),
            'upright': _UPRIGHT,
        },
        'terminations': {
            'fall': _FALL,
            'out_of_bounds': _definition(
                'End the episode if the robot leaves its walking lane.',
                half_width=_Param(0.7, 0.01, 100.0),
                min_x=_Param(-0.4, -100.0, 100.0),
            ),
            'finish': _definition('Succeed when the robot reaches world x.', x=_Param(1.5, 0.01, 100.0)),
        },
        'algorithm': {'ppo': _PPO},
    },
    't2/dribble': {
        'command': {'goal': _definition(
            'Set the field bounds and the goal on the positive x edge.',
            half_length=_Param(1.5, 0.1, 100.0),
            half_width=_Param(1.2, 0.1, 100.0),
            goal_half_width=_Param(0.6, 0.05, 100.0),
            goal_height=_Param(1.0, 0.05, 10.0),
        )},
        'observation': {'dribble_v1': _definition('Released T2 observation with ball and goal state.')},
        'action': {'default_pose': _definition(
            'Add normalized joint offsets around the default T2 pose.',
            scale=_Param(0.45, 1e-6, math.pi),
        )},
        'rewards': {
            'ball_approach': _reward(
                'Reduction in robot-to-ball distance above a minimum gap.', 1.5,
                min_distance=_Param(0.32, 0.0, 10.0),
            ),
            'ball_progress': _reward('Reduction in ball-to-goal distance, in metres.', 3.0),
            'time_cost': _reward('Apply a constant on every control tick.', -0.005),
            'action_effort': _EFFORT,
            'goal': _reward('Apply when the goal termination fires.', 10.0),
            'out_of_bounds': _reward('Apply when the bounds termination fires.', -6.5),
            'fall': _reward('Apply when the fall termination fires.', -5.0),
            'upright': _UPRIGHT,
        },
        'terminations': {
            'goal': _definition('Succeed when the entire ball crosses the goal line within the opening.'),
            'out_of_bounds': _definition('End the episode if the ball or robot leaves the field.'),
            'fall': _FALL,
        },
        'algorithm': {'ppo': _PPO},
    },
}
_NAMES = {'t2/walk': 'T2 Walk', 't2/dribble': 'T2 Dribble'}
_FIELDS = {'schema_version', 'task', 'name', *_SECTIONS}


def _validate(data: Mapping, *, frozen=False, locate=lambda *path: None) -> TaskSpec:
    def fail(message, *path) -> NoReturn:
        raise DSLError(message, locate(*path))

    if not isinstance(data, Mapping) or data.keys() != _FIELDS:
        fail('expected a task with name, command, observation, action, rewards, terminations and algorithm')
    if type(data['schema_version']) is not int or data['schema_version'] != SCHEMA_VERSION:
        fail(f'unsupported task schema version; expected {SCHEMA_VERSION}')
    task_id = data['task']
    if not isinstance(task_id, str) or task_id not in _CATALOG:
        fail("task must be 't2/walk' or 't2/dribble'", 'task')
    name = data['name']
    if not isinstance(name, str) or not name.strip() or len(name) > 100 or not name.isprintable():
        fail('name must be a printable title of 1–100 characters', 'name')
    catalog = _CATALOG[task_id]

    def validate_node(raw, section, index=None):
        path = (section,) if index is None else (section, index)
        if not isinstance(raw, Mapping) or raw.keys() != {'kind', 'params'}:
            fail(f'{section} must contain a kind and its parameters', *path)
        kind, params = raw['kind'], raw['params']
        if not isinstance(kind, str) or kind not in catalog[section]:
            fail(f'unsupported {section} kind {kind!r} for {task_id}', *path, 'kind')
        definition = catalog[section][kind]
        if not isinstance(params, Mapping):
            fail(f'{kind} parameters must be a mapping', *path)
        for param in params:
            if param not in definition.params:
                fail(f'{kind} has no parameter {param!r}', *path, param)
        values = {}
        for param, rule in definition.params.items():
            if frozen and param not in params:
                fail(f'frozen {kind} is missing {param!r}', *path)
            try:
                values[param] = rule.validate(params.get(param, rule.default))
            except ValueError as error:
                fail(f'{kind}.{param} {error}', *path, param)
        return NodeSpec(kind, MappingProxyType(values))

    nodes: dict[str, Any] = {}
    for section in _SECTIONS:
        raw = data[section]
        if section in _MANY:
            if not isinstance(raw, (list, tuple)):
                fail(f'{section} must be a list of {_MANY[section]} calls', section)
            seen = set()
            items = []
            for index, value in enumerate(raw):
                item = validate_node(value, section, index)
                if item.kind in seen:
                    fail(f'duplicate {section} kind {item.kind!r}', section, index)
                seen.add(item.kind)
                items.append(item)
            nodes[section] = tuple(items)
        else:
            nodes[section] = validate_node(raw, section)
    if task_id == 't2/dribble':
        cmd = nodes['command'].params
        if cmd['goal_half_width'] > cmd['half_width']:
            fail('goal.goal_half_width cannot exceed half_width', 'command', 'goal_half_width')
    return TaskSpec(task_id, name, **nodes)


def _node(kind: str, **params: int | float) -> NodeSpec:
    return NodeSpec(kind, MappingProxyType(params))


def command(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def observation(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def action(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def reward(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def termination(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def algorithm(kind: str, **params: int | float) -> NodeSpec:
    return _node(kind, **params)


def task(
    kind: str, *, name: str, command: NodeSpec, observation: NodeSpec, action: NodeSpec,
    rewards: Sequence[NodeSpec], terminations: Sequence[NodeSpec], algorithm: NodeSpec,
) -> TaskSpec:
    """Allow the declaration to be imported as ordinary Python by its author."""
    return _validate({
        'schema_version': SCHEMA_VERSION, 'task': kind, 'name': name,
        'command': command.as_dict(), 'observation': observation.as_dict(),
        'action': action.as_dict(), 'rewards': [node.as_dict() for node in rewards],
        'terminations': [node.as_dict() for node in terminations], 'algorithm': algorithm.as_dict(),
    })


def default_task(task: str) -> TaskSpec:
    if not isinstance(task, str) or task not in _CATALOG:
        raise DSLError("task must be 't2/walk' or 't2/dribble'")
    raw: dict[str, Any] = {'schema_version': SCHEMA_VERSION, 'task': task, 'name': _NAMES[task]}
    for section, definitions in _CATALOG[task].items():
        nodes = [
            {'kind': kind, 'params': definition.defaults()}
            for kind, definition in definitions.items()
            if definition.default_enabled
        ]
        raw[section] = nodes if section in _MANY else nodes[0]
    return TaskSpec.from_dict(raw)


def _render_call(section: str, kind: str, params: Mapping[str, int | float]) -> str:
    factory = _MANY.get(section, section)
    return f'{factory}({kind!r}' + ''.join(f', {name}={value!r}' for name, value in params.items()) + ')'


def template_source(task: str) -> str:
    spec = default_task(task)
    lines = [
        f'"""{spec.name} training recipe for EFC Lab."""', '',
        'from efc_lab.dsl import action, algorithm, command, observation, reward, task, termination', '',
        'TASK = task(', f'    {spec.task!r},', f'    name={spec.name!r},',
    ]
    for section in _SECTIONS:
        value = getattr(spec, section)
        if section in _MANY:
            lines.append(f'    {section}=[')
            lines.extend(f'        {_render_call(section, node.kind, node.params)},' for node in value)
            lines.append('    ],')
        else:
            call = f'    {section}={_render_call(section, value.kind, value.params)},'
            if len(call) <= 100:
                lines.append(call)
            else:
                lines.extend([f'    {section}={section}(', f'        {value.kind!r},'])
                lines.extend(f'        {name}={parameter!r},' for name, parameter in value.params.items())
                lines.append('    ),')
    return '\n'.join([*lines, ')', ''])


_Span = tuple[int, int]


class _Coordinates:
    """Translate CPython's byte columns, tokenize's columns, and VS Code's UTF-16."""

    def __init__(self, text: str):
        self.text = text
        self.starts = [0, *(match.end() for match in re.finditer(r'\r\n|\r|\n', text))]
        self.lines = [text[start:end] for start, end in zip(self.starts, [*self.starts[1:], len(text)])]

    def offset(self, line: int, column: int, *, byte_column=False) -> int:
        index = max(0, line - 1)
        if index >= len(self.lines):
            return len(self.text)
        text = self.lines[index]
        if byte_column:
            column = len(text.encode('utf-8')[:column].decode('utf-8'))
        return self.starts[index] + min(max(0, column), len(text.rstrip('\r\n')))

    def span(self, node: ast.AST) -> _Span:
        return (
            self.offset(node.lineno, node.col_offset, byte_column=True),
            self.offset(node.end_lineno, node.end_col_offset, byte_column=True),
        )

    def position(self, offset: int) -> dict:
        line = bisect_right(self.starts, offset) - 1
        character = len(self.text[self.starts[line]:offset].encode('utf-16-le')) // 2
        return {'line': line, 'character': character}

    def range(self, span: _Span) -> dict:
        return {'start': self.position(span[0]), 'end': self.position(span[1])}

    def leading(self, offset: int) -> tuple[int, str]:
        line = self.position(offset)['line']
        start = self.starts[line]
        return start, self.text[start:offset]


@dataclass
class _Call:
    node: ast.Call
    kind: str
    params: dict[str, ast.AST]


class _Document:
    def __init__(self, source: str, filename: str):
        if not isinstance(source, str):
            raise DSLError('task source must be text')
        try:
            if len(source) > MAX_SOURCE_BYTES or len(source.encode('utf-8')) > MAX_SOURCE_BYTES:
                raise DSLError(f'task source exceeds {MAX_SOURCE_BYTES} bytes')
        except UnicodeError as error:
            raise DSLError('task source must be valid UTF-8') from error
        self.source = source
        self.filename = filename
        self.coords = _Coordinates(source)
        self.anchors: dict[tuple, ast.AST] = {}
        self.calls: dict[str, _Call] = {}
        self.imports: set[str] = set()
        newline = re.search(r'\r\n|\r|\n', source)
        self.newline = newline.group() if newline else '\n'
        try:
            body = ast.parse(source, filename=str(filename), mode='exec').body
        except SyntaxError as error:
            start = self.coords.offset(error.lineno or 1, (error.offset or 1) - 1)
            end = self.coords.offset(error.end_lineno or error.lineno or 1, (error.end_offset or 1) - 1)
            raise DSLError(error.msg, self.coords.range((start, max(start, end)))) from error
        except (ValueError, RecursionError) as error:
            raise DSLError('task source could not be parsed') from error
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
                and type(body[0].value.value) is str:
            body = body[1:]
        while body and isinstance(body[0], ast.ImportFrom):
            statement, *body = body
            if statement.module != 'efc_lab.dsl' or statement.level != 0:
                self.fail('only imports from efc_lab.dsl are allowed in a task recipe', statement)
            for alias in statement.names:
                if alias.name not in _FACTORIES or alias.asname or alias.name in self.imports:
                    self.fail('import each DSL factory by its original name at most once', alias)
                self.imports.add(alias.name)
                self.last_import = alias
        if not body:
            self.fail('expected one TASK = task(...) declaration')
        if len(body) > 1:
            self.fail('only one TASK = task(...) declaration is allowed', body[1])
        statement = body[0]
        if not isinstance(statement, ast.Assign) or len(statement.targets) != 1 \
                or not isinstance(statement.targets[0], ast.Name) or statement.targets[0].id != 'TASK':
            self.fail('expected one TASK = task(...) declaration', statement)
        self.statement = statement
        root, args = self.call(statement.value, 'task')
        self.root = root
        self.anchors[()] = root
        self.anchors['task',] = root.args[0]
        if args.keys() != {'name', *_SECTIONS}:
            self.fail('task() needs name, command, observation, action, rewards, terminations and algorithm', root)
        self.anchors['name',] = args['name']
        raw: dict[str, Any] = {
            'schema_version': SCHEMA_VERSION,
            'task': self.string(root.args[0]),
            'name': self.string(args['name']),
        }
        for section in _SECTIONS:
            element = args[section]
            self.anchors[section,] = element
            if section in _MANY:
                if not isinstance(element, (ast.List, ast.Tuple)):
                    self.fail(f'{section} must be a list or tuple of {_MANY[section]} calls', element)
                if len(element.elts) > 32:
                    self.fail(f'{section} can contain at most 32 calls', element)
                raw[section] = [self.parse_node(node, section, index) for index, node in enumerate(element.elts)]
            else:
                raw[section] = self.parse_node(element, section)
        self.raw = raw

    def fail(self, message: str, node: ast.AST | None = None) -> NoReturn:
        source_range = self.coords.range(self.coords.span(node)) if node else None
        raise DSLError(message, source_range)

    def call(self, node: ast.AST, name: str) -> tuple[ast.Call, dict[str, ast.AST]]:
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name) or node.func.id != name:
            self.fail(f'expected a {name}(...) declaration', node)
        if name not in self.imports:
            self.fail(f'import {name} from efc_lab.dsl before using it', node.func)
        if len(node.args) != 1:
            self.fail(f'{name}() takes one positional kind and keyword parameters', node)
        params = {}
        for keyword in node.keywords:
            if keyword.arg is None or keyword.arg in params:
                self.fail('keyword parameters must be named explicitly and used once', keyword)
            params[keyword.arg] = keyword.value
        return node, params

    def string(self, node: ast.AST) -> str:
        if not isinstance(node, ast.Constant) or type(node.value) is not str:
            self.fail('expected a string literal', node)
        return node.value

    def number(self, node: ast.AST) -> int | float:
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return node.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)) \
                and isinstance(node.operand, ast.Constant) and type(node.operand.value) in (int, float):
            return -node.operand.value if isinstance(node.op, ast.USub) else node.operand.value
        self.fail('expected a numeric literal', node)

    def parse_node(self, node: ast.AST, section: str, index: int | None = None) -> dict:
        call, params = self.call(node, _MANY.get(section, section))
        kind = self.string(call.args[0])
        path = (section,) if index is None else (section, index)
        self.anchors[path] = call
        self.anchors[(*path, 'kind')] = call.args[0]
        for param, expression in params.items():
            self.anchors[(*path, param)] = expression
        self.calls[f'{section}/{kind}'] = _Call(call, kind, params)
        return {'kind': kind, 'params': {param: self.number(expression) for param, expression in params.items()}}

    def locate(self, *path) -> dict:
        while path not in self.anchors:
            path = path[:-1]
        return self.coords.range(self.coords.span(self.anchors[path]))

    def spec(self) -> TaskSpec:
        return _validate(self.raw, locate=self.locate)


def parse_task(source: str, filename: str = '<task>') -> TaskSpec:
    """Read and validate a task declaration without executing it."""
    return _Document(source, filename).spec()


def load_task(path: str | Path) -> TaskSpec:
    filename = Path(path)
    with filename.open('rb') as file:
        contents = file.read(MAX_SOURCE_BYTES + 1)
    if len(contents) > MAX_SOURCE_BYTES:
        raise DSLError(f'task source exceeds {MAX_SOURCE_BYTES} bytes')
    try:
        source = contents.decode('utf-8-sig')
    except UnicodeError as error:
        raise DSLError('task source must be valid UTF-8') from error
    return parse_task(source, str(filename))


def inspect_source(source: str, filename: str = '<task>') -> dict:
    """Return the validated blueprint and zero-based UTF-16 source ranges."""
    document = _Document(source, filename)
    spec = document.spec()
    catalog = _CATALOG[spec.task]
    nodes = []
    palette = []
    for section in _SECTIONS:
        settings = getattr(spec, section)
        definitions = catalog[section]
        for node in settings if section in _MANY else (settings,):
            node_id = f'{section}/{node.kind}'
            call = document.calls[node_id]
            nodes.append({
                'id': node_id, 'section': section, 'kind': node.kind,
                'description': definitions[node.kind].description, 'params': dict(node.params),
                'range': document.coords.range(document.coords.span(call.node)),
                'param_ranges': {
                    name: document.coords.range(document.coords.span(value)) for name, value in call.params.items()
                },
                'removable': section in _MANY,
            })
        if section in _MANY:
            palette.extend({
                'section': section, 'kind': kind, 'description': definition.description,
                'params': definition.defaults(),
            } for kind, definition in definitions.items() if f'{section}/{kind}' not in document.calls)
    return {'task': spec.task, 'name': spec.name, 'nodes': nodes, 'edges': _edges(spec, nodes), 'palette': palette}


def _edges(spec: TaskSpec, nodes: list[dict]) -> list[dict]:
    present = {node['id'] for node in nodes}
    command_id = f'command/{spec.command.kind}'
    action_id = f'action/{spec.action.kind}'
    algorithm_id = f'algorithm/{spec.algorithm.kind}'
    edges = []

    def feed(source, target):
        if source in present and target in present:
            edges.append({'source': source, 'target': target})

    feed(command_id, f'observation/{spec.observation.kind}')
    if spec.task == 't2/walk':
        feed(command_id, action_id)
        feed(command_id, 'rewards/velocity_tracking')
    else:
        feed(command_id, 'rewards/ball_progress')
        feed(command_id, 'terminations/goal')
        feed(command_id, 'terminations/out_of_bounds')
    feed(action_id, 'rewards/action_effort')
    for node in spec.terminations:
        feed(f'terminations/{node.kind}', f'rewards/{node.kind}')
    for node in nodes:
        if node['section'] not in ('command', 'algorithm'):
            feed(node['id'], algorithm_id)
    return edges


@dataclass(frozen=True)
class _Part:
    span: _Span
    comma: _Span | None


def _parts(document: _Document, node: ast.AST) -> tuple[list[_Part], _Span, _Span]:
    """Find top-level arguments/items and separators, including redundant parentheses."""
    coords = document.coords
    start, end = coords.span(node)
    if isinstance(node, ast.Call):
        # Parenthesizing the function name is legal Python; seek the actual call.
        start = coords.span(node.func)[1]
    normalized = document.source.replace('\r\n', '\n').replace('\r', '\n')
    opened = None
    depth = 0
    part: _Span | None = None
    parts = []
    ignored = {tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT}
    for token in tokenize.generate_tokens(io.StringIO(normalized).readline):
        token_start = coords.offset(*token.start)
        if token_start < start or token.type in ignored:
            continue
        if token_start >= end:
            break
        span = token_start, coords.offset(*token.end)
        op = token.string if token.type == tokenize.OP else ''
        if opened is None:
            if op in ('(', '['):
                opened = span
            continue
        if depth == 0 and op in (')', ']'):
            if part is not None:
                parts.append(_Part(part, None))
            return parts, opened, span
        if depth == 0 and op == ',':
            if part is not None:
                parts.append(_Part(part, span))
                part = None
            continue
        if op in ('(', '[', '{'):
            depth += 1
        elif op in (')', ']', '}'):
            depth -= 1
        part = (part[0] if part is not None else span[0], span[1])
    raise DSLError('could not locate the declaration delimiters')


def _apply(source: str, changes: list[tuple[int, int, str]]) -> str:
    for start, end, replacement in sorted(changes, reverse=True):
        source = source[:start] + replacement + source[end:]
    return source


def _set(document: _Document, edit: Mapping) -> str:
    node_id, param = edit.get('node'), edit.get('param')
    if not isinstance(node_id, str) or node_id not in document.calls:
        raise DSLError('the node to edit does not exist')
    call = document.calls[node_id]
    section = node_id.split('/', 1)[0]
    definition = _CATALOG[document.raw['task']][section][call.kind]
    if not isinstance(param, str) or param not in definition.params:
        document.fail(f'{call.kind} has no parameter {param!r}', call.node)
    expression = call.params.get(param)
    try:
        value = definition.params[param].validate(edit.get('value'))
    except ValueError as error:
        document.fail(f'{call.kind}.{param} {error}', expression or call.node)
    if expression is not None:
        start, end = document.coords.span(expression)
        return _apply(document.source, [(start, end, repr(value))])
    parts, _, _ = _parts(document, call.node)
    anchor = parts[0].span[1]
    return _apply(document.source, [(anchor, anchor, f', {param}={value!r}')])


def _add(document: _Document, edit: Mapping) -> str:
    section, kind = edit.get('section'), edit.get('kind')
    if not isinstance(section, str) or section not in _MANY:
        raise DSLError('only rewards and terminations can be added')
    catalog = _CATALOG[document.raw['task']][section]
    if not isinstance(kind, str) or kind not in catalog:
        raise DSLError(f'unsupported {section} kind {kind!r}')
    if f'{section}/{kind}' in document.calls:
        document.fail(f'{kind!r} already exists in {section}', document.calls[f'{section}/{kind}'].node)
    definition = catalog[kind]
    params = edit.get('params', {})
    if not isinstance(params, Mapping):
        raise DSLError('new node parameters must be a mapping')
    values = definition.defaults()
    for param, value in params.items():
        if param not in definition.params:
            raise DSLError(f'{kind} has no parameter {param!r}')
        try:
            values[param] = definition.params[param].validate(value)
        except ValueError as error:
            raise DSLError(f'{kind}.{param} {error}') from error
    element = document.anchors[section,]
    parts, opened, closed = _parts(document, element)
    entry = _render_call(section, kind, values)
    changes = []
    close_line, close_indent = document.coords.leading(closed[0])
    if close_line > opened[0] and not close_indent.strip():
        indent = close_indent + '    '
        if parts:
            _, leading = document.coords.leading(parts[-1].span[0])
            if not leading.strip():
                indent = leading
            if parts[-1].comma is None:
                tail = parts[-1].span[1]
                changes.append((tail, tail, ','))
        changes.append((close_line, close_line, f'{indent}{entry},{document.newline}'))
    elif not parts:
        changes.append((opened[1], opened[1], entry + (',' if isinstance(element, ast.Tuple) else '')))
    elif parts[-1].comma is None:
        tail = parts[-1].span[1]
        changes.append((tail, tail, f', {entry}'))
    else:
        tail = parts[-1].comma[1]
        changes.append((tail, tail, f' {entry},'))
    factory = _MANY[section]
    if factory not in document.imports:
        tail = document.coords.span(document.last_import)[1]
        changes.append((tail, tail, f', {factory}'))
    return _apply(document.source, changes)


def _remove(document: _Document, edit: Mapping) -> str:
    node_id = edit.get('node')
    if not isinstance(node_id, str) or node_id not in document.calls:
        raise DSLError('the node to remove does not exist')
    section = node_id.split('/', 1)[0]
    call = document.calls[node_id]
    if section not in _MANY:
        document.fail('only rewards and terminations can be removed', call.node)
    element = document.anchors[section,]
    parts, _, _ = _parts(document, element)
    target_span = document.coords.span(call.node)
    for index, part in enumerate(parts):
        start, end = part.span
        if start <= target_span[0] and end >= target_span[1]:
            break
    else:
        document.fail('could not locate the node to remove', call.node)
    if part.comma and not document.source[end:part.comma[0]].strip():
        end = part.comma[1]
        changes = []
    elif part.comma:
        changes = [(*part.comma, '')]
    else:
        changes = []
    # Drop an otherwise empty line, retaining nearby comments and blank lines.
    line_start, prefix = document.coords.leading(start)
    line_end = re.match(r'[ \t]*(\r\n|\r|\n)', document.source[end:])
    if not prefix.strip() and line_end is not None:
        start, end = line_start, end + line_end.end()
    changes.append((start, end, ''))
    if isinstance(element, ast.Tuple) and len(parts) == 2 and index == 0 and parts[1].comma is None:
        tail = parts[1].span[1]
        changes.append((tail, tail, ','))
    return _apply(document.source, changes)


def edit_source(source: str, edits: Sequence[Mapping], filename: str = '<task>') -> str:
    """Apply ordered ``set``, ``add`` and ``remove`` edits and validate the result.

    ``set`` takes ``node``, ``param``, and a numeric ``value``. ``add`` takes
    ``section``, ``kind`` and optional ``params``; ``remove`` takes ``node``.
    Edits target stable node IDs from ``inspect_source`` and operate on text
    slices. The caller can save the returned source as a single undoable edit.
    """
    if not isinstance(edits, (list, tuple)) or len(edits) > 64:
        raise DSLError('provide a list of at most 64 task edits')
    document = _Document(source, filename)
    document.spec()
    operations = {
        'set': (_set, {'op', 'node', 'param', 'value'}, set()),
        'add': (_add, {'op', 'section', 'kind'}, {'params'}),
        'remove': (_remove, {'op', 'node'}, set()),
    }
    for edit in edits:
        op = edit.get('op') if isinstance(edit, Mapping) else None
        if not isinstance(op, str) or op not in operations:
            raise DSLError('expected a set, add or remove task edit')
        apply, required, optional = operations[op]
        if not required <= edit.keys() <= required | optional:
            raise DSLError(f'invalid fields for a {op} task edit')
        document = _Document(apply(document, edit), filename)
    document.spec()
    return document.source
