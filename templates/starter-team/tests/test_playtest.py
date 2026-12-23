"""Built-source fidelity and policy revision changes at the match boundary."""

from __future__ import annotations

import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from time import time
from uuid import uuid4

import brain
import pytest
from brain.source import inspect_source
from robocup_core.contracts import BallObservation, BallSource, MatchPhase, PublicMatchState, SeatObservation, VisibleRobot, WorldPose
from robocup_core.testing import FakePlant
from workbench.team_plugins import SeatPilotContext

from efc_starter_team import create_pilot
from efc_starter_team.playtest import (
    ACTIVE_FILE, BLUEPRINT, GRAPH, REQUEST_FILE, RESPONSE_FILE, TRACE_FILE,
    Strategy, atomic_json, poll_reload, read_json,
)


ROOT = Path(__file__).resolve().parents[1]
BLUE = {f"blue_{number}": number for number in range(1, 6)}


@pytest.fixture
def playtest(tmp_path, monkeypatch):
    session = tmp_path / "playtest"
    subprocess.run(
        [sys.executable, str(ROOT / "scripts/build_playtest.py"), "--session-root", str(session),
         "--studio-root", str(Path(brain.__file__).resolve().parents[1])],
        check=True, capture_output=True, text=True,
    )
    monkeypatch.setenv("EFC_PLAYTEST_SESSION", str(session))
    return session


def make_pilot(seat):
    return create_pilot(SeatPilotContext(seat, 1, BLUE, "stadium", 11, 7, 2.6, "t2"))


def frame(t2_asset, seat="blue_2"):
    return SeatObservation(
        seat, 0, replace(FakePlant(t2_asset.profile).read_proprio(), world_pose=WorldPose(4.5, 0, 0)),
        BallObservation(True, (1, 0), source=BallSource.CAMERA),
        PublicMatchState(MatchPhase.PLAY, can_act=True, generation=1),
        players=(VisibleRobot("blue_3", 1, (8.4, 2.5)),),
    )


def staged_request(session, content, expires_at=None):
    request_id = uuid4().hex
    revisions = session / "revisions"
    revisions.mkdir(exist_ok=True)
    path = revisions / f"{request_id}.py"
    path.write_text(content)
    atomic_json(session / REQUEST_FILE, {
        "requestId": request_id, "sourceHash": Strategy.load(path).source_hash,
        "expiresAt": time() + 3 if expires_at is None else expires_at,
    })
    return request_id, path


def last_trace(path):
    return json.loads(path.read_text().splitlines()[-1])


def test_compiled_strategy_changes_real_shot_and_branch_on_explicit_reload(playtest, t2_asset, monkeypatch):
    monkeypatch.setattr("efc_starter_team.playtest.monotonic", lambda: time() * 100)
    pilot = make_pilot("blue_2")
    obs = frame(t2_asset)
    before = pilot.poll_command(obs, None)
    initial = read_json(playtest / ACTIVE_FILE)
    latest = last_trace(playtest / TRACE_FILE)
    source = Path(initial["sourcePath"]).read_text()
    graph = next(g for g in inspect_source(source)["graphs"] if g["id"] == GRAPH)
    assert {event["node"] for event in latest["events"]} <= {node["id"] for node in graph["nodes"]}
    assert before.skill == "shoot" and before.params["speed"] == 7
    assert latest["result"]["command"]["seq"] == before.seq
    assert latest["result"]["plan"]["intent"] == "shoot"

    changed = source.replace("open_limit=6.0", "open_limit=3.0")
    request_id, _ = staged_request(playtest, changed)
    assert poll_reload() is True
    assert read_json(playtest / RESPONSE_FILE)["ok"] is True
    revision = read_json(playtest / ACTIVE_FILE)
    assert revision["requestId"] == request_id
    after = pilot.poll_command(replace(obs, sim_time=0.2), None)
    assert after.skill == "shoot" and pilot.intent == "pass"
    assert after.params["speed"] != before.params["speed"]
    updated = last_trace(Path(revision["tracePath"]))
    assert updated["player"] == latest["player"] == "blue_2"
    assert updated["tick"] == latest["tick"] + 1
    assert updated["sourceHash"] != latest["sourceHash"]
    assert updated["result"]["plan"]["intent"] == "too_far"
    assert updated["result"]["intent"] == "pass"
    assert updated["result"]["command"]["seq"] == after.seq
    range_call = next(n for n in graph["nodes"] if n.get("function") == "within_shooting_range")
    branch = "branch:" + range_call["id"].split(":")[1]
    assert next(e["values"]["taken"] for e in latest["events"] if e["node"] == branch) is False
    assert next(e["values"]["taken"] for e in updated["events"] if e["node"] == branch) is True


@pytest.mark.parametrize("fail_mode", ["expired", "invalid"])
def test_failed_reload_keeps_current_version(playtest, t2_asset, fail_mode):
    pilot = make_pilot("blue_2")
    initial = read_json(playtest / ACTIVE_FILE)
    source = Path(initial["sourcePath"]).read_text()
    request_id, staged = staged_request(
        playtest, source.replace("speed=7.0", "speed=2.0"),
        expires_at=time() - 1 if fail_mode == "expired" else None,
    )
    if fail_mode == "invalid":
        staged.write_text("broken! python")
    assert poll_reload() is False
    response = read_json(playtest / RESPONSE_FILE)
    assert response["requestId"] == request_id and response["ok"] is False
    assert read_json(playtest / ACTIVE_FILE) == initial
    assert pilot.poll_command(frame(t2_asset), None).params["speed"] == 7
    assert last_trace(playtest / TRACE_FILE)["sourceHash"] == initial["sourceHash"]


def test_trace_has_independent_seat_ticks(playtest, t2_asset):
    for seat in ("blue_1", "blue_2"):
        pilot = make_pilot(seat)
        for sim_time in (0.0, 0.1):
            pilot.poll_command(replace(frame(t2_asset, seat), sim_time=sim_time), None)
    records = [json.loads(line) for line in (playtest / TRACE_FILE).read_text().splitlines()]
    assert [(r["player"], r["tick"]) for r in records] == [
        ("blue_1", 0), ("blue_1", 1), ("blue_2", 0), ("blue_2", 1),
    ]
