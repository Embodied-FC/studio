from efc_starter_team import create_pilot
from efc_starter_team.football import FootballPilot
from robocup_core.testing import ScriptedPilot
from workbench.app import Workbench, WorkbenchConfig, seats_for_match


def test_five_team_radio_takeover_and_reset(t2_asset):
    app = Workbench(t2_asset, WorkbenchConfig(
        seats=seats_for_match(5, pitch="stadium", kickoff_formation=True),
        pitch="stadium", team_policies={1: create_pilot, 2: create_pilot},
        record_analysis=True, ball_position=(0, 0, 0.11),
    ))
    try:
        assert len(app.config.teams) == len(app.seats) == 10
        for blue, red in zip(app.seats[:5], app.seats[5:]):
            assert blue.pose.x == -red.pose.x and blue.pose.y == -red.pose.y
        gateway = app.gateways["blue_2"]
        buddy = app.gateways["blue_3"]
        pilot = app.pilots["blue_2"]
        # Reconstruct the same requests without access to a scene, channel or other pilots.
        replica = FootballPilot("blue_2", 1, pilot.numbers, goal_width=app.goal_width)
        replica.on_claimed(gateway.capabilities)
        for tick in range(7):
            receipt = gateway.latest_receipt
            app.tick()
            if tick == 0:
                assert not buddy.observation.team_radio
            replica.poll_command(gateway.observation, receipt)
            assert replica.last_command == gateway.control_frame.requested
        assert {r["sender"] for r in buddy.observation.team_radio} == {
            "blue_1", "blue_2", "blue_4", "blue_5",
        }
        assert app.match_view.snapshot[1]["blue_2"]["decision"]["intent"] == "press"
        assert "inspection" not in app.match_view.state
        assert gateway.claim(ScriptedPilot("sub"), force=True)
        app.tick()
        assert pilot.sighting is None and gateway.active_pilot.pilot_id == "sub"
        assert all(r["sender"] != "blue_2" for r in buddy.observation.team_radio)
        assert "decision" not in app.match_view.snapshot[1]["blue_2"]
        assert gateway.release("sub")
        app.tick()
        assert gateway.active_pilot == pilot.identity and pilot.sighting
        assert app._referee_action("penalize", "blue_2").accepted
        app.tick()
        assert pilot.intent == "idle" and not gateway.observation.team_radio
        assert app._referee_action("unpenalize", "blue_2").accepted
        assert app._referee_action("restart", None).accepted
        app.tick()
        assert not pilot.sighting and gateway.active_skill == "hold"
        assert app._referee_action("resume", None).accepted
        app.tick()
        assert not gateway.observation.team_radio and pilot.generation == app.engine.generation
    finally:
        app.stop()
