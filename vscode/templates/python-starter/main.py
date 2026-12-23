import brain as br


@br.decision_graph
def decide(value: float) -> float:
    return value
