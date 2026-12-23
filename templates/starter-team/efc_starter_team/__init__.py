"""Reference team as an optional EFC Arena workbench plug-in."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from workbench.team_plugins import SeatPilotContext

    from .football import FootballPilot


def create_pilot(context: SeatPilotContext) -> FootballPilot:
    """Configure one reference team player with Arena's public seat contract."""
    from .football import FootballPilot

    if context.pitch not in ("stadium", "beijing2026") or context.robot_family != "t2":
        raise ValueError("the starter team requires T2 robots on stadium or beijing2026")
    if context.team_id not in (1, 2) or not 1 <= len(context.roster) <= 5:
        raise ValueError("the starter team supports up to five seats on the blue or red side")
    return FootballPilot(
        context.seat, context.team_id, context.roster,
        half_length=context.half_length, half_width=context.half_width,
        goal_width=context.goal_width, transmit=context.transmit,
    )
