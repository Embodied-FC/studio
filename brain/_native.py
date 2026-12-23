"""Runtime for explicitly built, trusted brain_nodes_v1 libraries."""

import ctypes as ct
from dataclasses import dataclass
from keyword import iskeyword
from math import isfinite

from ._definitions import validate
from .parameter import param


class _Port(ct.Structure):
    _fields_ = [("name", ct.c_char_p), ("type", ct.c_char_p), ("unit", ct.c_char_p),
                ("parameter", ct.c_uint32), ("value", ct.c_double), ("minimum", ct.c_double),
                ("maximum", ct.c_double), ("step", ct.c_double)]


_Invoke = ct.CFUNCTYPE(ct.c_int, ct.POINTER(ct.c_double), ct.c_uint32, ct.POINTER(ct.c_double))


class _Node(ct.Structure):
    _fields_ = [("name", ct.c_char_p), ("category", ct.c_char_p), ("label", ct.c_char_p),
                ("result", ct.c_char_p), ("count", ct.c_uint32), ("inputs", ct.POINTER(_Port)),
                ("invoke", _Invoke)]


class _Library(ct.Structure):
    _fields_ = [("version", ct.c_uint32), ("count", ct.c_uint32), ("nodes", ct.POINTER(_Node))]


_TYPES = {"int": int, "float": float, "bool": bool}


def _text(value):
    if value is None:
        raise ValueError("Null string in C++ node registration")
    return value.decode("utf-8")


def _name(value):
    name = _text(value)
    if (not name.isascii() or not name.isidentifier() or iskeyword(name)
            or name.startswith("__") or name in {*_TYPES, "next", "_br", "_lib", "_load"}):
        raise ValueError(f"Invalid or reserved C++ node/port name: {name!r}")
    return name


def _type(value):
    dtype = _text(value)
    if dtype not in _TYPES:
        raise ValueError(f"Unknown C++ port type: {dtype}")
    return dtype


@dataclass(frozen=True)
class Input:
    name: str
    dtype: str
    default: int | float | bool | None
    hints: dict


def _input(port):
    name, dtype = _name(port.name), _type(port.type)
    if port.parameter == 0:
        bounds = param(min=-(2**31), max=2**31 - 1) if dtype == "int" else {}
        return Input(name, dtype, None, bounds)
    if port.parameter != 1:
        raise ValueError(f"Invalid parameter flag for {name}")
    value, lo, hi, step = port.value, port.minimum, port.maximum, port.step
    if not all(isfinite(v) for v in (value, lo, hi, step)):
        raise ValueError(f"Non-finite metadata for {name}")
    if dtype == "bool":
        if value not in (0, 1) or (lo, hi, step) != (0, 1, 1):
            raise ValueError(f"Boolean parameter {name} needs 0/1 and step 1")
    elif dtype == "int":
        if not all(v.is_integer() and -(2**31) <= v < 2**31 for v in (value, lo, hi, step)):
            raise ValueError(f"Expected int32 metadata for {name}")
        lo, hi, step = int(lo), int(hi), int(step)
    hints = param(min=lo, max=hi, step=step, unit=_text(port.unit))
    default = _TYPES[dtype](value)
    validate(default, dtype, hints)
    return Input(name, dtype, default, hints)


class Function:
    def __init__(self, node):
        self.name = _name(node.name)
        self.label = _text(node.label)
        self.category = _text(node.category)
        self.result = _type(node.result)
        if not node.invoke or node.count > 256 or (node.count and not node.inputs):
            raise ValueError(f"Invalid registration for {self.name}")
        self.invoke = node.invoke
        self.inputs = [_input(port) for port in node.inputs[:node.count]] if node.count else []
        if len({p.name for p in self.inputs}) != len(self.inputs):
            raise ValueError(f"Duplicate input in {self.name}")
        optional = False
        for port in self.inputs:
            if port.default is None and optional:
                raise ValueError(f"Required input {port.name} after a parameter in {self.name}")
            optional = port.default is not None

    def __call__(self, *values):
        if len(values) != len(self.inputs):
            raise TypeError(f"Unexpected argument count for {self.name}")
        for port, value in zip(self.inputs, values):
            if type(value) not in (bool, int, float):
                raise TypeError(f"{self.name}.{port.name} requires a scalar")
            validate(value, port.dtype, port.hints)
        args = (ct.c_double * len(values))(*values)
        result = ct.c_double()
        status = self.invoke(args, len(values), ct.byref(result))
        if status == 1:
            raise ValueError(f"{self.name}: input outside C++ type range")
        if status == 2:
            raise RuntimeError(f"{self.name}: C++ exception")
        if status == 3:
            raise ValueError(f"{self.name}: non-finite C++ result")
        if status:
            raise RuntimeError(f"{self.name}: unexpected C++ status {status}")
        return _TYPES[self.result](result.value)


class Library:
    def __init__(self, path):
        # Keep the library handle alive for the lifetime of its function pointers.
        self.handle = ct.CDLL(str(path))
        entry = self.handle.brain_nodes_v1
        entry.argtypes = []
        entry.restype = ct.POINTER(_Library)
        result = entry()
        if not result or result.contents.version != 1:
            raise ValueError("Expected brain_nodes_v1 ABI version 1")
        table = result.contents
        if not table.nodes or not 0 < table.count <= 4096:
            raise ValueError("Invalid C++ node count")
        self.nodes = {}
        for raw in table.nodes[:table.count]:
            fn = Function(raw)
            if fn.name in self.nodes:
                raise ValueError(f"Duplicate C++ node: {fn.name}")
            self.nodes[fn.name] = fn
