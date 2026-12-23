"""Optional UI hints for a literal argument at a call site."""

from math import isfinite


def _number(value):
    return (type(value) is int and abs(value) < 2**53 or
            type(value) is float and isfinite(value))


def param(*, label=None, min=None, max=None, step=None, unit=None, choices=None):
    for number in (min, max, step):
        if number is not None and not _number(number):
            raise ValueError("Bounds and step must be finite numbers in the exact editor range")
    if min is not None and max is not None and min > max:
        raise ValueError("Minimum exceeds maximum")
    if step is not None and step <= 0:
        raise ValueError("Step must be positive")
    if any(x is not None and not isinstance(x, str) for x in (label, unit)):
        raise ValueError("Label and unit must be strings")
    if choices is not None:
        if not isinstance(choices, (tuple, list)) or not choices or any(
            type(x) not in (str, bool) and not _number(x)
            for x in choices
        ):
            raise ValueError("Choices must be a nonempty list of literal values")
        choices = list(choices)
    hints = dict(label=label, min=min, max=max, step=step, unit=unit, choices=choices)
    return {key: value for key, value in hints.items() if value is not None}
