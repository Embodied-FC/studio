"""Run `python3 -m brain.cpp build football.cpp` in this directory first."""

import json

import brain as br
from football_nodes import add_margin, can_shoot


@br.decision_graph
def decide(distance: float) -> str:
    if can_shoot(distance, radius=0.65):
        return "Shoot"
    return "Chase"


if __name__ == "__main__":
    with br.trace() as events:
        result = decide(1.2)
    print(json.dumps(br.trace_file(__file__, events, result), allow_nan=False, indent=2))
