"""Portable scalar nodes for Brain graphs.

The C++17 compiler lowers these same function bodies. Time values are seconds;
coordinates use the same frame and unit as their corresponding targets.
"""

from math import hypot, isfinite, pow

import brain as br


def _require_finite(*values):
    try:
        if all(type(value) in (int, float) and isfinite(value) for value in values):
            return
    except OverflowError:
        pass
    raise ValueError("expected finite numbers")


@br.node(role="pure", category="Math", label="Clamp",
         params={"lower": br.param(label="Lower"), "upper": br.param(label="Upper")})
def clamp(value: float, lower: float = 0.0, upper: float = 1.0) -> float:
    """Limit a value to the closed interval [lower, upper]."""
    _require_finite(value, lower, upper)
    if lower > upper:
        raise ValueError("lower exceeds upper")
    if value < lower:
        return float(lower)
    if value > upper:
        return float(upper)
    return float(value)


@br.node(role="pure", category="Math", label="Lerp",
         params={"amount": br.param(label="Amount", min=0, max=1, step=0.01)})
def lerp(start: float, end: float = 1.0, amount: float = 0.5) -> float:
    """Linearly interpolate from start to end; amount must be in [0, 1]."""
    _require_finite(start, end, amount)
    if amount < 0.0 or amount > 1.0:
        raise ValueError("amount must be in [0, 1]")
    if amount == 0.0:
        return float(start)
    if amount == 1.0:
        return float(end)
    if (start <= 0.0 and end >= 0.0) or (start >= 0.0 and end <= 0.0):
        end_term = amount * float(end)
        start_term = (1.0 - amount) * start
        return end_term + start_term
    delta = amount * (end - float(start))
    result = start + delta
    if (start < end and result > end) or (start > end and result < end):
        return float(end)
    return result


@br.node(role="pure", category="Math", label="Normalize",
         params={"lower": br.param(label="Lower"), "upper": br.param(label="Upper")})
def normalize(value: float, lower: float = 0.0, upper: float = 1.0) -> float:
    """Map the interval to [0, 1], saturating outside; an empty span gives zero."""
    _require_finite(value, lower, upper)
    if lower > upper:
        raise ValueError("lower exceeds upper")
    if lower == upper or value <= lower:
        return 0.0
    if value >= upper:
        return 1.0
    span = upper - float(lower)
    if isfinite(span):
        return (value - float(lower)) / span
    return (0.5 * value - 0.5 * lower) / (0.5 * upper - 0.5 * lower)


@br.node(role="pure", category="Math", label="Distance 2D",
         params={"target_x": br.param(label="Target X"), "target_y": br.param(label="Target Y")})
def distance_2d(x: float, y: float = 0.0, target_x: float = 0.0, target_y: float = 0.0) -> float:
    """Euclidean distance to the target, including for very small or large coordinates."""
    _require_finite(x, y, target_x, target_y)
    result = hypot(x - float(target_x), y - float(target_y))
    if not isfinite(result):
        raise ValueError("distance is outside the finite range")
    return result


@br.node(role="condition", category="Time", label="Interval Elapsed",
         params={"since": br.param(label="Started At", unit="s"),
                 "interval": br.param(label="Interval", min=0, unit="s")})
def interval_elapsed(now: float, since: float = 0.0, interval: float = 1.0) -> bool:
    """Check the elapsed interval using caller-supplied timestamps in seconds."""
    _require_finite(now, since, interval)
    if interval < 0.0:
        raise ValueError("interval must be nonnegative")
    return now >= since and now - float(since) >= interval


@br.node(role="scorer", category="Utility", label="Response Curve",
         params={"exponent": br.param(label="Exponent", min=0, step=0.1)})
def response_curve(value: float, exponent: float = 2.0) -> float:
    """Raise a saturated [0, 1] input to a nonnegative exponent."""
    _require_finite(value, exponent)
    if exponent < 0.0:
        raise ValueError("exponent must be nonnegative")
    if value <= 0.0:
        return pow(0.0, exponent)
    if value >= 1.0:
        return 1.0
    return pow(value, exponent)


@br.node(role="scorer", category="Utility", label="Weighted Sum",
         params={"first_weight": br.param(label="First Weight"),
                 "second_weight": br.param(label="Second Weight")})
def weighted_sum(first: float, second: float = 0.0,
                 first_weight: float = 1.0, second_weight: float = 1.0) -> float:
    """Add the two weighted scores, allowing signed scores and weights."""
    _require_finite(first, second, first_weight, second_weight)
    first_term = first * float(first_weight)
    second_term = second * float(second_weight)
    result = first_term + second_term
    if not isfinite(result):
        raise ValueError("weighted sum is outside the finite range")
    return result


@br.node(role="pure", category="Utility", label="Argmax",
         params={"second": br.param(label="Second Score")})
def argmax(first: float, second: float = 0.0) -> int:
    """Return the zero-based index of the greater of two scores; ties select index 0."""
    _require_finite(first, second)
    if second > first:
        return 1
    return 0
