"""Offline sample: distance=2.0 and clearance=1.0 give a score of 0.4375."""

import brain as br
from brain.std import normalize, response_curve, weighted_sum


@br.decision_graph
def pass_score(distance: float, clearance: float) -> float:
    progress = normalize(distance, lower=0.0, upper=4.0)
    benefit = response_curve(progress, exponent=2.0)
    space = normalize(clearance, lower=0.0, upper=1.0)
    return weighted_sum(benefit, space, first_weight=0.75, second_weight=0.25)
