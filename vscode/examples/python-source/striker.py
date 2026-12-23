"""Run with python striker.py after installing brain-studio."""

import json
from math import hypot

import brain as br


@br.node(category="Perception", label="Ball distance")
def ball_distance(x: float, y: float) -> float:
    return hypot(x, y)


@br.node(category="Perception", label="Forward distance")
def forward_distance(x: float, y: float) -> float:
    return abs(x)


@br.node(category="Decision", label="In shooting range", params={
    "radius": br.param(label="Control range", min=0.1, max=4.0, step=0.05, unit="m"),
})
def in_range(distance: float, radius: float) -> bool:
    return distance <= radius


@br.node(category="Motion", label="Send intent")
def intent(action: str) -> str:
    return action


@br.behavior_graph(pilot=True)
def striker(ball_x: float, ball_y: float, visible: bool) -> str:
    if not visible:
        return execute("Search")
    distance = ball_distance(ball_x, ball_y)
    action = choose_action(distance)
    return execute(action)


@br.decision_graph
def choose_action(distance: float) -> str:
    close = in_range(distance, radius=0.65)  # metres from the robot
    if close:
        return "Shoot"
    else:
        return "Chase"


@br.skill_graph
def execute(action: str) -> str:
    return intent(action)


@br.node(category="Decision", label="Add safety margin")
def add_margin(distance: float) -> float:
    return distance + 0.2


if __name__ == "__main__":
    from pathlib import Path

    source = Path(__file__).read_bytes()
    with br.trace() as events:
        result = striker(1.2, 0.2, True)
    print(json.dumps(br.trace_record(source, events, result), indent=2))
