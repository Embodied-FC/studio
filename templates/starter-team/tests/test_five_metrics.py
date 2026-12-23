"""Offline evidence: issued requests, actual execution and contact are distinct."""

from io import StringIO
import json
from pathlib import Path
import runpy
from types import SimpleNamespace as NS

from robocup_core.contracts import MatchPhase, SkillCommand, WorldPose


def measure(frames, team=0, takeovers=()):
    evaluate = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/evaluate_five.py"))["evaluate"]
    engine = NS(phase=MatchPhase.PLAY, team_index=lambda seat: team, score=(0, 0))
    runner = NS(frame_count=0)
    scene = NS(sim_time=0.0, ball_position=lambda: (*frames[runner.frame_count][0], .11))
    gateway = NS()
    pilot = NS(receiver=None)
    match = NS(engine=engine, runner=runner, scene=scene, field_length=22, gateways={"p": gateway},
               dt_s=.25, referee_calls=[])

    def tick():
        nonlocal pilot
        _, request, skill, intent, contacts = frames[runner.frame_count]
        if runner.frame_count in takeovers:
            pilot = NS(receiver=None)
        pilot.intent = intent
        obs = NS(sim_time=scene.sim_time, ball=NS(visible=True), team_radio=(),
                 proprio=NS(upright_cos=1, world_pose=WorldPose(0, 0, 0)))
        gateway.control_frame = NS(observation=obs, requested=request, executing=NS(skill=skill, seq=request.seq),
                                   source=pilot)
        match.touches = [("p", t) for t in contacts]
        runner.frame_count += 1
        scene.sim_time += match.dt_s
        if runner.frame_count == len(frames):
            engine.phase = MatchPhase.FINISHED
            scene.ball_position = lambda: (0, 0, .11)
        return NS(sim_time=scene.sim_time, referee_call=None)

    match.tick = tick
    log = StringIO()
    row = evaluate(match, log)["seats"]["p"]
    return row, [json.loads(line) for line in log.getvalue().splitlines()]


def test_actual_dribble_streaks_survive_refresh_but_not_preemption():
    # A contact carried over from walking counts for the run, not as a new touch.
    row, events = measure([
        ((0, 0), SkillCommand("walk", 1), "walk", "move", [.125]),
        ((0, 0), SkillCommand("dribble", 2), "dribble", "carry", [.375]),
        ((0, 0), SkillCommand("dribble", 3), "dribble", "carry", [.6875, .75]),
        ((0, 0), SkillCommand("dribble", 4), "get_up", "carry", []),
        ((0, 0), SkillCommand("dribble", 5), "dribble", "carry", []),
    ])
    assert (row["dribble_runs"], row["dribble_frames"]) == (2, 3)
    assert (row["dribble_with_touch"], row["dribble_touches"], row["touches"]) == (1, 1, 2)
    assert [e["dribble"] for e in events if e["kind"] == "touch"] == [False, True]
    assert [e["run"] for e in events if e["kind"] == "dribble_contact"] == [1]


def test_long_shots_use_pre_step_position_attack_direction_and_new_request():
    for team, sign in [(0, 1), (1, -1)]:
        first = SkillCommand("shoot", 1)
        row, events = measure([
            ((sign * 5, 0), first, "shoot", "shoot", []),
            ((0, 0), first, "shoot", "shoot", []),
            ((0, 0), SkillCommand("shoot", 2), "shoot", "pass", []),
            ((sign * 5, 1), SkillCommand("shoot", 3), "get_up", "shoot", []),
        ], team)
        assert (row["long_shot_requests"], row["shoot_requests"], row["pass_requests"]) == (1, 3, 1)
        assert [e["goal_distance_m"] for e in events if e["kind"] == "kick_request"] == [6, 11, 37**.5]


def test_shot_task_contact_is_independent_of_touch_debounce():
    shot = SkillCommand("shoot", 2)
    row, events = measure([
        ((0, 0), SkillCommand("dribble", 1), "dribble", "carry", [.2]),
        ((0, 0), shot, "shoot", "shoot", [.3, .31]),
        ((0, 0), shot, "shoot", "shoot", [.51]),
        ((0, 0), SkillCommand("shoot", 3), "get_up", "shoot", [.76]),
        ((0, 0), SkillCommand("shoot", 4), "shoot", "clear", [.99]),
    ])
    assert row["shot_with_touch"] == 1 and row["touches"] == 1
    assert [e["t"] for e in events if e["kind"] == "shot_touch"] == [.3]


def test_takeover_restarts_sequences_and_dribble_runs_not_physical_contact():
    row, _ = measure([
        ((0, 0), SkillCommand("shoot", 1), "shoot", "pass", [.125]),
        ((0, 0), SkillCommand("shoot", 1), "shoot", "pass", [.375]),
        ((0, 0), SkillCommand("dribble", 2), "dribble", "carry", [.625]),
        ((0, 0), SkillCommand("dribble", 1), "dribble", "carry", [.875]),
    ], takeovers=(1, 3))
    assert (row["pass_requests"], row["pass_with_touch"]) == (2, 2)
    assert (row["dribble_runs"], row["dribble_with_touch"]) == (2, 2)
    assert row["touches"] == 1
