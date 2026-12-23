"""Parse manual input frames and bind typed source-graph parameters."""

from inspect import Parameter, signature
import json
from math import isfinite

try:
    from annotationlib import Format
except ImportError:  # Python 3.10-3.13
    Format = None


_MAX_INTEGER = 2**53 - 1
_MAX_FRAMES = 1024
_PRIMITIVES = (bool, int, float, str)
_ANNOTATIONS = {
    spelling: kind for kind in _PRIMITIVES
    for spelling in (kind.__name__, repr(kind.__name__), f'"{kind.__name__}"')
}
_VISIBILITY = frozenset(("visible", "known", "detected"))
_BALL_VALUES = frozenset(("ball_x", "ball_y", "ball_field_x", "ball_field_y", "distance", "ball_range"))
_KINDS = ("Behavior", "Decision", "Skill")


class GraphInputError(ValueError):
    """Invalid input to a decorated source graph."""


def _unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise GraphInputError(f"Duplicate input field {key!r}")
        result[key] = value
    return result


def _invalid_constant(text):
    raise GraphInputError(f"Non-finite JSON constant: {text}")


def _check_scalar(value):
    if type(value) not in _PRIMITIVES:
        raise GraphInputError("Expected a JSON boolean, number, or string")
    if type(value) is int and abs(value) > _MAX_INTEGER:
        raise GraphInputError("Integer outside the exact editor range")
    if type(value) is float and not isfinite(value):
        raise GraphInputError("Expected a finite number")


def load_inputs(text):
    """Read one object or a sequence of 1 to 1024 objects without coercion."""
    try:
        data = json.loads(text, object_pairs_hook=_unique_fields, parse_constant=_invalid_constant)
    except GraphInputError:
        raise
    except (ValueError, TypeError, RecursionError) as error:
        raise GraphInputError(f"Invalid JSON input: {error}") from None
    frames = data if type(data) is list else [data]
    if not 1 <= len(frames) <= _MAX_FRAMES:
        raise GraphInputError(f"Expected 1 to {_MAX_FRAMES} input frames")
    for index, frame in enumerate(frames, 1):
        if type(frame) is not dict:
            raise GraphInputError(f"Frame {index}: inputs must be a JSON object")
        for name, value in frame.items():
            try:
                _check_scalar(value)
            except GraphInputError as error:
                raise GraphInputError(f"Frame {index}.{name}: {error}") from None
    return data


def _input_type(annotation):
    if type(annotation) is str:
        return _ANNOTATIONS.get(annotation)
    return next((kind for kind in _PRIMITIVES if kind is annotation), None)


def _matches(value, expected):
    return type(value) is expected or (expected is float and type(value) is int)


def bind_inputs(fn, inputs, *, missing_ball=False):
    """Validate supplied inputs and defaults, and return keyword arguments."""
    name = getattr(fn, "__name__", "Graph")
    metadata = getattr(fn, "__brain__", {})
    if metadata.get("kind") not in _KINDS:
        raise GraphInputError(f"{name}: expected a decorated source graph")
    if type(inputs) is not dict or any(type(key) is not str for key in inputs):
        raise GraphInputError(f"{name}: inputs must be a JSON object")

    # Deferred annotations must stay text on Python 3.14 and later, too.
    sig = signature(fn, annotation_format=Format.STRING) if Format else signature(fn, eval_str=False)
    for parameter in sig.parameters.values():
        if parameter.kind not in (Parameter.POSITIONAL_OR_KEYWORD, Parameter.KEYWORD_ONLY):
            raise GraphInputError(f"{name}.{parameter.name}: expected a named parameter")
    try:
        bound = sig.bind(**inputs)
    except TypeError as error:
        raise GraphInputError(f"{name}: {error}") from None
    bound.apply_defaults()

    flags = _VISIBILITY.intersection(sig.parameters)
    allow_missing = (missing_ball is True and any(inputs.get(key) is False for key in flags)
                     and all(bound.arguments[key] is False for key in flags))
    hints = metadata["params"]
    for key, value in bound.arguments.items():
        label = f"{name}.{key}"
        dtype = _input_type(sig.parameters[key].annotation)
        if dtype is None:
            raise GraphInputError(f"{label}: expected a bool, int, float, or str annotation")
        if value is None and allow_missing and key in inputs and key in _BALL_VALUES and dtype in (int, float):
            continue
        if not _matches(value, dtype):
            raise GraphInputError(f"{label}: Expected {dtype.__name__}")
        try:
            _check_scalar(value)
            options = hints.get(key, {})
            if "choices" in options and not any(
                _matches(choice, dtype) and choice == value for choice in options["choices"]
            ):
                raise GraphInputError("Value outside permitted choices")
            if ("min" in options and value < options["min"] or
                    "max" in options and value > options["max"]):
                raise GraphInputError("Value outside parameter bounds")
        except GraphInputError as error:
            raise GraphInputError(f"{label}: {error}") from None
        except TypeError:
            raise GraphInputError(f"{label}: Invalid parameter constraints") from None
        if dtype is float:
            bound.arguments[key] = float(value)
    return dict(bound.arguments)
