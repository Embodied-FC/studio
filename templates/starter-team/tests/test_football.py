"""Decision and radio contracts without a physics backend."""

import math
from dataclasses import replace

import pytest

from robocup_core.contracts import (
    BallObservation, BallSource, MatchPhase, PublicMatchState, SeatObservation,
    SkillPhase, SkillReceipt, VisibleRobot, WorldPose,
)
from efc_starter_team.football import FootballPilot
from robocup_core.testing import FakePlant
from workbench.team_radio import TeamRadio


BLUE = {f"blue_{n}": n for n in range(1, 6)}
RED = {f"red_{n}": n for n in range(1, 6)}


@pytest.fixture
def frame(t2_asset):
    proprio = FakePlant(t2_asset.profile).read_proprio()
    return SeatObservation(
        "blue_2", 0, proprio, BallObservation(True, (1.0, 0.0), source=BallSource.CAMERA),
        PublicMatchState(MatchPhase.PLAY, can_act=True, generation=1),
    )


def test_transport_latency_rate_ttl_and_team_boundary(frame):
    radio = TeamRadio(BLUE)
    sender = FootballPilot("blue_2", 1, BLUE, transmit=lambda m: radio.send("blue_2", m))
    sender.poll_command(frame, None)
    assert not radio.receive("blue_3", 0.079, 1)
    assert not radio.receive("blue_2", 0.2, 1)
    assert not radio.receive("red_3", 0.2, 1)
    assert not radio.receive("blue_3", 0.2, 2)
    first, = radio.receive("blue_3", 0.08, 1)
    assert first["ball"] == (1, 0, 0)
    radio.send("blue_2", {**first, "sent": 0.1})
    radio.send("blue_2", {**first, "sent": 0.2})
    assert radio.receive("blue_3", 0.26, 1)[0]["sent"] == 0
    assert radio.receive("blue_3", 0.28, 1)[0]["sent"] == 0.2
    assert not radio.receive("blue_3", 1, 1)
    sender.on_released("human")
    assert not radio.receive("blue_3", 0.3, 1)


@pytest.mark.parametrize("source", [BallSource.SIM_TRUTH, BallSource.TEAM_RADIO, BallSource.NONE])
def test_no_privileged_ball_or_radio_echo(frame, source):
    sent = []
    pilot = FootballPilot("blue_2", 1, BLUE, transmit=sent.append)
    report = {"sender": "blue_3", "generation": 1, "sent": 0, "pose": (-4, 0, 0),
              "ball": (1, 0, 0), "intent": "support", "receiver": None, "target": None}
    obs = replace(frame, sim_time=0.1, ball=replace(frame.ball, source=source), team_radio=(report,))
    assert pilot.poll_command(obs, None).skill == "walk"
    assert pilot.intent == "press" and pilot.ball_source == "radio"
    assert sent[-1]["ball"] is None
    pilot.poll_command(replace(obs, sim_time=1), None)
    assert pilot.ball_source == "memory"
    pilot.poll_command(replace(obs, sim_time=2.6), None)
    assert pilot.intent == "search" and pilot.sighting is None


def test_chase_and_shoot_are_not_restarted(frame):
    pilot = FootballPilot("blue_2", 1, BLUE)
    far = replace(frame, ball=replace(frame.ball, position_robot=(4, 0)))
    chase = pilot.poll_command(far, None)
    assert chase.skill == "chase"
    running = SkillReceipt("chase", chase.seq, SkillPhase.RUNNING)
    assert pilot.poll_command(replace(far, sim_time=0.1), running) is None
    shot = pilot.poll_command(replace(frame, sim_time=0.2), running)
    assert shot.skill == "shoot" and shot.params["heading_world"] == pytest.approx(0)
    shooting = SkillReceipt("shoot", shot.seq, SkillPhase.RUNNING)
    assert pilot.poll_command(replace(far, sim_time=0.3), shooting) is None
    next_cmd = pilot.poll_command(replace(far, sim_time=0.4), replace(shooting, phase=SkillPhase.SUCCEEDED))
    assert next_cmd.skill == "chase" and next_cmd.seq > shot.seq


def test_mirror_and_restarts(frame):
    red = FootballPilot("red_2", 2, RED)
    obs = replace(frame, seat="red_2",
                  proprio=replace(frame.proprio, world_pose=WorldPose(0, 0, math.pi)))
    assert abs(red.poll_command(obs, None).params["heading_world"]) == pytest.approx(math.pi)
    assert red.sighting.xy == pytest.approx((-1, 0))
    after = replace(obs, sim_time=0.02, ball=BallObservation(),
                    match=replace(obs.match, generation=2))
    assert red.poll_command(after, None).skill == "walk"
    assert red.intent == "search"
    red.poll_command(replace(obs, sim_time=1), None)
    assert red.poll_command(replace(obs, sim_time=1.02, match=replace(obs.match, can_act=False)), None) is None
    assert red.sighting is None and red.intent == "idle"


def test_silent_stationary_player_does_not_block_forever(frame):
    pilot = FootballPilot("blue_2", 1, BLUE)
    obs = replace(frame, players=(VisibleRobot("blue_3", 1, (0.9, 0.3)),))
    pilot.poll_command(obs, None)
    assert pilot.intent == "support"
    assert pilot.poll_command(replace(obs, sim_time=1.6), None).skill == "shoot"


def test_recovery_cannot_freeze_a_camera_detection(frame):
    messages = []
    pilot = FootballPilot("blue_2", 1, BLUE, transmit=messages.append)
    pilot.poll_command(frame, None)
    down = replace(frame, sim_time=0.5, proprio=replace(frame.proprio, upright_cos=0.1))
    pilot.poll_command(down, None)
    assert messages[-1] is None and pilot.ball_source == "memory"
    recovery = SkillReceipt("get_up", 55, SkillPhase.RUNNING)
    assert pilot.poll_command(replace(down, sim_time=3), recovery) is None
    assert pilot.sighting is None and pilot.ball_source == "unknown"


def test_active_kick_takes_priority_until_ball_moves_away(frame):
    pilot = FootballPilot("blue_2", 1, BLUE)
    peer = {"sender": "blue_3", "generation": 1, "sent": 0, "pose": (2.35, 0, 0),
            "ball": (1, 0, 0), "intent": "shoot", "receiver": None, "target": None}
    obs = replace(frame, sim_time=0.1, team_radio=(peer,))
    assert pilot.poll_command(obs, None).skill == "walk"
    free = replace(obs, sim_time=0.2, ball=replace(frame.ball, position_robot=(0.4, 0)))
    assert pilot.poll_command(free, None).skill == "shoot"


def test_pass_receiving_and_interception(frame):
    sent = []
    sender = FootballPilot("blue_2", 1, BLUE, transmit=sent.append)
    mate = VisibleRobot("blue_3", 1, (4, 2))
    obs = replace(frame, players=(mate,))
    assert sender.poll_command(obs, None).skill == "shoot"
    assert sender.intent == "pass" and sender.receiver == "blue_3"
    receiver = FootballPilot("blue_3", 1, BLUE)
    receiving = replace(frame, seat="blue_3", sim_time=0.1, ball=BallObservation(),
                        proprio=replace(frame.proprio, world_pose=WorldPose(4, 2, 0)),
                        team_radio=({**sent[-1], "sender": "blue_2"},))
    assert receiver.poll_command(receiving, None).skill == "walk"
    assert receiver.intent == "receive" and receiver.target == sender.target
    # The invitation can outlive the packet, but cannot refresh ball memory.
    silent = replace(receiving, sim_time=1, team_radio=(), players=(VisibleRobot("blue_2", 1, (0, 0)),))
    receiver.poll_command(silent, None)
    assert receiver.intent == "receive" and receiver.ball_source == "memory"
    receiver.poll_command(replace(silent, sim_time=1.6), None)
    assert receiver.intent == "support"
    blocked = replace(obs, sim_time=0.2, players=(mate, VisibleRobot("red_3", 2, (2.7, 1))))
    sender.poll_command(blocked, None)
    assert sender.receiver is None and sender.intent == "shoot"


def test_interceptor_can_arrive_before_a_pass_despite_open_lane(frame):
    pilot = FootballPilot("blue_2", 1, BLUE)
    # 1.1 m off the lane, well clear of the receiver, but fast enough to cut in.
    obs = replace(frame, players=(VisibleRobot("blue_3", 1, (5.5, 0)),
                                  VisibleRobot("red_3", 2, (3.5, 1.1))))
    pilot.poll_command(obs, None)
    assert pilot.intent != "pass"
    candidate, = [c for c in pilot.candidates if c["kind"] == "pass"]
    assert candidate["reason"] == "intercept" and candidate["margin"] <= .12
    assert candidate["score"] > 1.3 and not candidate["chosen"]


def test_keeper_stays_home_except_for_goal_threat(frame):
    pilot = FootballPilot("blue_1", 1, BLUE)
    obs = replace(frame, seat="blue_1", proprio=replace(frame.proprio, world_pose=WorldPose(-10, 0, 0)),
                  ball=replace(frame.ball, position_robot=(10, 3)))
    assert pilot.poll_command(obs, None).skill == "walk"
    assert pilot.intent == "keeper" and pilot.target[0] < -9
    assert pilot.poll_command(replace(obs, sim_time=0.2, ball=frame.ball), None).skill == "shoot"
    assert pilot.intent == "clear"


@pytest.fixture
def carry_frame(frame):
    return replace(frame, ball=replace(frame.ball, position_camera_flu=(1.2, 0, -0.3)))


@pytest.mark.parametrize("side,team,roster,s", [("blue", 1, BLUE, 1), ("red", 2, RED, -1)])
def test_carry_uses_local_lane_and_mirrors(carry_frame, capability_factory, side, team, roster, s):
    seat = f"{side}_2"
    pilot = FootballPilot(seat, team, roster)
    pilot.on_claimed(capability_factory(robot_id=seat))
    obs = replace(carry_frame, seat=seat, proprio=replace(
        carry_frame.proprio, world_pose=WorldPose(0, 0, 0 if s == 1 else math.pi)))
    # The keeper blocks the distant goal, not our next two metres.
    far = VisibleRobot("keeper", 3-team, (10*s, 0))
    first = pilot.poll_command(replace(obs, players=(far,)), None)
    assert first.skill == "dribble" and pilot.intent == "carry"
    assert pilot.target == pytest.approx((3*s, 0))
    running = SkillReceipt("dribble", first.seq, SkillPhase.RUNNING)
    near = VisibleRobot("defender", 3-team, (2.3*s, -0.2*s))
    second = pilot.poll_command(replace(obs, sim_time=0.1, players=(near,)), running)
    assert second.skill == "dribble" and s*pilot.target[1] > 0.5
    assert pilot.receiver is None
    side_pose = WorldPose(0, 6.6*s, 0 if s == 1 else math.pi)
    wing = replace(obs, sim_time=0.2, proprio=replace(obs.proprio, world_pose=side_pose))
    assert pilot.poll_command(wing, replace(running, seq=second.seq)).skill == "dribble"
    assert abs(pilot.target[1]) < 6.6


def test_carry_contests_first_touch_then_releases(carry_frame, capability_factory):
    pilot = FootballPilot("blue_2", 1, BLUE)
    pilot.on_claimed(capability_factory())
    first = pilot.poll_command(carry_frame, None)
    duel = replace(carry_frame, sim_time=0.1,
                   ball=replace(carry_frame.ball, position_robot=(0.46, 0)),
                   players=(VisibleRobot("red_2", 2, (1.18, -0.08)),))
    running = SkillReceipt("dribble", first.seq, SkillPhase.RUNNING)
    second = pilot.poll_command(duel, running)
    assert second.skill == "dribble"
    lost = replace(duel, sim_time=0.2, ball=replace(duel.ball, position_robot=(2.1, 0)))
    assert pilot.poll_command(lost, replace(running, seq=second.seq)).skill == "chase"
    assert pilot.intent == "press"


def test_only_live_carry_survives_a_brief_camera_miss(carry_frame, capability_factory):
    messages = []
    pilot = FootballPilot("blue_2", 1, BLUE, transmit=messages.append)
    pilot.on_claimed(capability_factory())
    first = pilot.poll_command(carry_frame, SkillReceipt("dribble", 80, SkillPhase.REJECTED))
    assert first.skill == "dribble"
    running = SkillReceipt("dribble", first.seq, SkillPhase.RUNNING)
    blind = replace(carry_frame, sim_time=0.2, ball=BallObservation())
    assert pilot.poll_command(blind, running) is None
    assert messages[-1]["intent"] == "carry" and messages[-1]["ball"] is None
    assert pilot.poll_command(replace(blind, sim_time=0.4), running).skill == "walk"
    assert pilot.intent != "carry"
    second = pilot.poll_command(replace(carry_frame, sim_time=0.5), None)
    rejected = SkillReceipt("dribble", second.seq, SkillPhase.REJECTED)
    assert pilot.poll_command(replace(carry_frame, sim_time=0.6), rejected).skill != "dribble"


def test_carry_yields_to_through_ball_finishing_range_and_stall(carry_frame, capability_factory):
    for expected, players, x, now in [
        ("pass", (VisibleRobot("blue_3", 1, (5.2, 2)),), 0, 0.1),
        ("shoot", (), 6, 0.1),
        ("shoot", (), 0, 2.5),
        ("clear", (), -10, 0.1),
    ]:
        pilot = FootballPilot("blue_2", 1, BLUE)
        pilot.on_claimed(capability_factory())
        first = pilot.poll_command(carry_frame, None)
        assert first.skill == "dribble"
        obs = replace(carry_frame, sim_time=now, players=players,
                      proprio=replace(carry_frame.proprio, world_pose=WorldPose(x, 0, 0)))
        running = SkillReceipt("dribble", first.seq, SkillPhase.RUNNING)
        assert pilot.poll_command(obs, running).skill == "shoot"
        assert pilot.intent == expected


def test_carrier_reserves_ball_but_not_a_loose_ball(carry_frame, capability_factory):
    pilot = FootballPilot("blue_2", 1, BLUE)
    pilot.on_claimed(capability_factory())
    peer = {"sender": "blue_3", "generation": 1, "sent": 0, "pose": (1.8, 1.15, 0),
            "ball": (1, 0, 0), "intent": "carry", "receiver": None, "target": (3, 0)}
    obs = replace(carry_frame, sim_time=0.1, team_radio=(peer,))
    assert pilot.poll_command(obs, None).skill == "walk"
    bids = {c["peer"]: c for c in pilot.candidates if c["kind"] == "bid"}
    assert bids["blue_3"]["chosen"] and bids["blue_2"]["reason"] == "reserved"
    assert bids["blue_2"]["score"] < bids["blue_3"]["score"]
    free = replace(obs, sim_time=0.2, ball=replace(obs.ball, position_robot=(0.4, 0)))
    assert pilot.poll_command(free, None).skill == "dribble"


def test_trace_scores_match_real_choices_and_never_enter_radio(carry_frame, capability_factory):
    sent = []
    pilot = FootballPilot("blue_2", 1, BLUE, transmit=sent.append)
    pilot.on_claimed(capability_factory())
    peer = VisibleRobot("blue_3", 1, (2.5, 0))
    obs = replace(carry_frame, players=(peer, VisibleRobot("blue_4", 1, (-2, 0))))
    command = pilot.poll_command(obs, None)
    assert command.skill == "dribble" and pilot.decision_time == 0
    trace = pilot.candidates
    lanes = [c for c in trace if c["kind"] == "carry"]
    assert len(lanes) == 5
    winner, = [c for c in lanes if c["chosen"]]
    assert winner["score"] == 1.25 and winner["target"] == pilot.target
    passes = {c["peer"]: c for c in trace if c["kind"] == "pass"}
    assert passes["blue_3"]["score"] == pytest.approx(1.95 + .8 - .12 * 1.95)
    assert passes["blue_3"]["reason"] == "carry" and not passes["blue_3"]["chosen"]
    assert passes["blue_4"]["reason"] == "gain" and passes["blue_4"]["score"] is None
    assert "candidates" not in sent[-1]
    pilot.poll_command(replace(obs, sim_time=.02), None)
    assert pilot.decision_time == 0 and pilot.candidates == trace
    pilot.poll_command(replace(obs, sim_time=.1, ball=BallObservation()),
                       SkillReceipt("dribble", command.seq, SkillPhase.RUNNING))
    assert pilot.decision_time == .1 and pilot.candidates[0]["reason"] == "occlusion"
    assert len(trace) > len(pilot.candidates)
    pilot.on_released("handoff")
    assert pilot.candidates == [] and pilot.decision_time is None


def test_trace_marks_blocked_pass_and_committed_shot(frame):
    pilot = FootballPilot("blue_2", 1, BLUE)
    obs = replace(frame, players=(VisibleRobot("blue_3", 1, (4, 2)),
                                  VisibleRobot("red_3", 2, (2.7, 1))))
    cmd = pilot.poll_command(obs, None)
    assert cmd.skill == "shoot" and pilot.intent == "shoot"
    rejected, = [c for c in pilot.candidates if c["kind"] == "pass"]
    assert rejected["reason"] == "blocked" and rejected["score"] is None
    shots = [c for c in pilot.candidates if c["kind"] == "shoot"]
    chosen, = [c for c in shots if c["chosen"]]
    assert chosen["target"] == pilot.target and chosen["reason"] == "fallback"
    assert chosen["score"] == max(c["score"] for c in shots)
    pilot.poll_command(replace(obs, sim_time=.1), SkillReceipt("shoot", cmd.seq, SkillPhase.RUNNING))
    ongoing, = pilot.candidates
    assert ongoing["reason"] == "shooting" and ongoing["score"] is None


def test_stadium_chase_to_dribble_to_shot(t2_asset):
    pytest.importorskip("mujoco")
    pytest.importorskip("torch")
    from efc_starter_team import create_pilot
    from workbench.app import Workbench, WorkbenchConfig, seats_for_match

    bench = Workbench(t2_asset, WorkbenchConfig(
        seats=seats_for_match(5, pitch="stadium", kickoff_formation=True)[:2],
        pitch="stadium", team_policies={1: create_pilot}, ball_position=(0., 0., .11)))
    touches = []
    skills = []
    try:
        for _ in range(500):
            bench.tick()
            skill = bench.gateways["blue_2"].active_skill
            if not skills or skills[-1] != skill:
                skills.append(skill)
            if skill == "dribble":
                for seat, t in bench.touches:
                    if seat == "blue_2":
                        touches.append((t, bench.scene.ball_position()[0]))
            if skill == "shoot":
                break
        assert skills == ["chase", "dribble", "shoot"]
        assert touches[-1][0] - touches[0][0] > 1
        assert touches[-1][1] - touches[0][1] > 3
    finally:
        bench.stop()
