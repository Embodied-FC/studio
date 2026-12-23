"""Editable Starter Team tactics, called by each player in the match."""

import brain as br


@br.node(category="Decision", label="Can control the ball")
def can_control(visible: bool, ball_distance: float) -> bool:
    return visible and ball_distance <= 1.55


@br.node(category="Decision", label="Within shooting range", params={
    "open_limit": br.param(label="Shot distance", min=0.0, max=30.0, step=0.1, unit="m"),
    "carrying_limit": br.param(label="Carry shot distance", min=0.0, max=30.0, step=0.1, unit="m"),
})
def within_shooting_range(goal_distance: float, carrying: bool, open_limit: float, carrying_limit: float) -> bool:
    return goal_distance <= (carrying_limit if carrying else open_limit)


@br.node(category="Decision", label="Select intent")
def play(intent: str) -> dict:
    return {"intent": intent}


@br.node(category="Motion", label="Shoot", params={
    "speed": br.param(label="Shot speed", min=0.1, max=10.0, step=0.1, unit="m/s"),
})
def shot(speed: float) -> dict:
    return {"intent": "shoot", "speed": speed}


@br.decision_graph(label="Starter Team · Select play")
def select_play(
    ball_known: bool, invited: bool, leading: bool, visible: bool, ball_distance: float,
    keeper: bool, forward: bool, own_box: bool, carrying: bool,
    goal_distance: float, lane: float,
) -> dict:
    if not ball_known:
        if invited:
            return play("receive")
        return play("search")
    if leading:
        if can_control(visible, ball_distance):
            if keeper:
                return play("clear")
            if own_box:
                return play("clear")
            if not within_shooting_range(goal_distance, carrying, open_limit=6.0, carrying_limit=4.5):
                return play("too_far")
            if lane < 0.55:
                return play("blocked")
            return shot(speed=7.0)
        return play("press")
    if invited:
        return play("receive")
    if keeper:
        return play("keeper")
    if forward:
        return play("support")
    return play("cover")
