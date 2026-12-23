"""Time alignment and access control for the referee's 5v5 decision replay."""

import base64
import gzip
import json
import os
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import numpy as np
import pytest

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
pytest.importorskip("mujoco")
pytest.importorskip("torch")

from robocup_core.contracts import MatchPhase
from efc_starter_team import create_pilot
from efc_starter_team.football import FootballPilot, Sighting
from robocup_core.testing import ScriptedPilot
from workbench.analysis import _decision
from workbench.app import Workbench, WorkbenchConfig, seats_for_match


def fetch(app, path, *, private=False, compressed=False):
    request = Request(app.console.url + path)
    if private:
        request.add_header("Authorization", f"Bearer {app.match_view.token}")
    if compressed:
        request.add_header("Accept-Encoding", "deflate,gzip")
    with urlopen(request, timeout=4) as response:
        assert response.headers["Cache-Control"] == "no-store"
        if compressed:
            assert response.headers["Content-Encoding"] == "gzip"
            return json.loads(gzip.decompress(response.read()))
        return json.load(response)


def test_decision_time_converts_from_sim_clock_and_rejects_stale_generations():
    pilot = FootballPilot("blue_2", 1, {"blue_2": 2})
    pilot.generation = 3
    pilot.decision_time = 0.2
    pilot.candidates = [{"kind": "carry", "score": .4, "chosen": True, "reason": "chosen"}]
    pilot.sighting = Sighting((1., -2.), .18, (2., 1.))
    pilot.ball_source = "camera"
    obs = SimpleNamespace(can_act=True, sim_time=.28, match=SimpleNamespace(generation=3))
    decision = _decision(pilot, obs, 13.1)
    assert decision["t"] == 13.02
    assert decision["age_s"] == .1
    assert decision["memory"] == (1., -2.)
    assert decision["estimate"] == pytest.approx((1.04, -1.98))
    assert decision["forecast"] == pytest.approx((1.84, -1.58))
    assert decision["candidates"] == pilot.candidates
    pilot.sighting = None
    pilot.ball_source = "unknown"
    unknown = _decision(pilot, obs, 13.1)
    assert all(unknown[k] is None for k in ("estimate", "forecast", "age_s", "memory"))
    obs.can_act = False
    assert _decision(pilot, obs, 13.1) is None
    obs.can_act = True
    obs.match.generation += 1
    assert _decision(pilot, obs, 13.1) is None


def test_referee_only_replay_matches_pre_step_sensor_frames(t2_asset, tmp_path):
    app = Workbench(t2_asset, WorkbenchConfig(
        seats=seats_for_match(5, pitch="stadium", kickoff_formation=True),
        pitch="stadium", team_policies={2: create_pilot}, record_analysis=True,
        record=tmp_path, ball_position=(0., 0., .11),
    ))
    try:
        app.start()
        path = "api/referee/analysis"
        with pytest.raises(HTTPError) as denied:
            fetch(app, path)
        assert denied.value.code == 403
        assert "analysis_available" not in fetch(app, "api/match/state")
        assert fetch(app, "api/match/state", private=True)["analysis_available"]
        assert fetch(app, path, private=True)["frames"] == []
        gateway = app.gateways["red_2"]
        expected = app.perception.ground_footprint("red_2", 11, 7)
        kickoff = app.scene.data.qpos.copy()
        app.tick()
        obs = gateway.control_frame.observation
        snapshot = fetch(app, path, private=True, compressed=True)
        assert snapshot["field"]["length"] == 22
        assert snapshot["numbers"]["red_2"] == snapshot["teams"]["red_2"] == 2
        first, = snapshot["frames"]
        scene = snapshot["scene"]
        assert scene["dt"] == .02 and scene["seats"] == list(app.scene.plants)
        assert scene["lens"]["position"] == list(app.asset.profile.camera.position)
        np.testing.assert_array_equal(np.frombuffer(base64.b64decode(first["motion"]), "<f4"),
                                      kickoff.astype("<f4"))
        assert first["ball"] == [0., 0.] and first["t"] == 0
        assert len(first["players"]) == 10
        red = first["players"]["red_2"]
        assert red["vision"] == [list(p) for p in expected]
        assert red["pose"] == list(obs.proprio.world_pose.as_tuple())
        assert red["visible"] == [p.robot_id for p in obs.players if p.visible]
        assert red["sees_ball"] == obs.ball.visible
        assert red["skill"] == gateway.control_frame.executing.skill
        assert red["gait"]["skill"] == red["skill"]
        assert red["gait"]["seq"] == gateway.control_frame.executing.seq
        for axis in ("vx", "vy", "vtheta"):
            assert red["gait"][axis] == gateway.control_frame.step_receipt.metrics[axis]
        decision = red["decision"]
        assert decision["t"] == 0 and decision["source"] == "camera"
        assert decision["seq"] == gateway.control_frame.requested.seq
        assert decision["intent"] == "press" and decision["target"] == pytest.approx([0., 0.])
        assert any(c["kind"] == "bid" and c["chosen"] for c in decision["candidates"])
        assert "candidates" not in fetch(app, "api/match/state", private=True)["inspection"]["red_2"]["decision"]
        assert first["players"]["blue_2"]["decision"] is None
        assert gateway.claim(ScriptedPilot("external"), force=True)
        for _ in range(5):
            app.tick()
        latest = fetch(app, path, private=True)
        assert latest["frames"][0] == first
        _, handoff, end = latest["frames"]
        assert handoff["t"] == .02 and end["t"] == .1
        assert len(base64.b64decode(handoff["motion"])) == 4 * len(kickoff)
        assert len(base64.b64decode(end["motion"])) == 4 * 4 * len(kickoff)
        assert len(end["gait_updates"]) == 3
        external = handoff["players"]["red_2"]
        assert external["gait"]["skill"] == "hold"
        assert external["pilot"] == "external" and external["decision"] is None
    finally:
        app.stop()
    with gzip.open(tmp_path / "analysis.json.gz") as recording:
        assert json.load(recording) == latest


def test_replay_headless_restart_finish_and_new_episode(t2_asset, tmp_path):
    app = Workbench(t2_asset, WorkbenchConfig(
        seats=seats_for_match(5, pitch="stadium", kickoff_formation=True),
        pitch="stadium", team_policies={1: create_pilot, 2: create_pilot}, record_analysis=True,
        duration_s=.32, record=tmp_path, ball_position=(0., 0., .11),
    ))
    try:
        app.tick()
        assert app._referee_action("restart", None).accepted
        app.tick()
        assert app._referee_action("resume", None).accepted
        for _ in range(5):
            app.tick()
        app.scene.place_ball((11.5, 0., .11))
        assert app.tick().referee_call
        for _ in range(12):
            app.tick()
        assert app.engine.phase is MatchPhase.FINISHED
        frames = json.loads(app.match_view.analysis.response(False))["frames"]
        assert [f["t"] for f in frames] == [0, .1, .2, .3]
        assert frames[0]["generation"] < frames[1]["generation"] < frames[2]["generation"]
        assert frames[-1]["score"] == [1, 0]
        assert app._referee_action("new_match", None).accepted
        assert json.loads(app.match_view.analysis.response(False))["frames"] == []
        assert app._referee_action("resume", None).accepted
        app.tick()
    finally:
        app.stop()
    with gzip.open(tmp_path / "analysis.json.gz") as recording:
        first, = json.load(recording)["frames"]
        assert first["t"] == 0 and first["score"] == [0, 0]
        assert len(base64.b64decode(first["motion"])) == app.scene.model.nq * 4
