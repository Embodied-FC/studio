#!/usr/bin/env python3
"""Run a headless T2 match. Global evidence stays in this offline evaluator."""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opponent", choices=("self", "chase"), default="self")
    parser.add_argument("--side", choices=("blue", "red"), default="blue",
                        help="side playing the team policy against chase")
    parser.add_argument("--duration", type=int, default=60, help="simulated seconds")
    parser.add_argument("--no-radio", action="store_true")
    parser.add_argument("--record", action="store_true", help="also save a native replay bundle")
    parser.add_argument("--output", type=Path, default=ROOT / "logs" / f"five_{datetime.now():%Y%m%d_%H%M%S_%f}")
    args = parser.parse_args(argv)
    if args.duration < 1:
        parser.error("--duration must be positive")
    return args


def timing(samples):
    import numpy as np

    if not samples:
        return {"count": 0}
    quantiles = np.percentile(samples, [50, 95, 99, 100])
    return {"count": len(samples), **dict(zip(("p50", "p95", "p99", "max"), map(float, quantiles)))}


def evaluate(match, log):
    """Count executed dribble runs, not streaming requests.

    dribble_with_touch counts runs with any contact; dribble_touches counts
    only new touch events (player change or >250 ms gap) during dribble.
    long_shot_requests counts shoot requests with intent 'shoot' and pre-step
    ball-to-opponent-goal-centre distance strictly over 6 m in the pitch plane.
    """
    from robocup_core.contracts import MatchPhase
    from robocup_core.robot.recovery_guard import RecoveryConfig

    recovery = RecoveryConfig()
    stats = {seat: Counter(frames=0, visible_frames=0, radio_frames=0, shoot_requests=0,
                           long_shot_requests=0, dribble_runs=0, dribble_frames=0,
                           dribble_with_touch=0, dribble_touches=0,
                           pass_requests=0, pass_with_touch=0, target_next_touch=0,
                           touches=0, shot_with_touch=0, falls=0, recoveries=0)
             for seat in match.gateways}
    samples = {seat: [] for seat in stats}
    down = set()
    last_source = {}
    last_request = {}
    last_state = {}
    last_touch = None
    touched_pass = {}
    touched_shot = {}
    dribbling = {}  # active seat -> whether this continuous run made contact
    pending_pass = None
    next_snapshot = 0.0

    def write(kind, now, **data):
        log.write(json.dumps({"t": round(now, 4), "kind": kind, **data},
                             allow_nan=False, separators=(",", ":")) + "\n")

    started = time.monotonic()
    while match.engine.phase is not MatchPhase.FINISHED:
        # A shot can move the ball or trigger an immediate referee reset in tick().
        ball_x, ball_y, _ = match.scene.ball_position()
        report = match.tick()
        snapshot = report.sim_time + 1e-6 >= next_snapshot
        positions = {}
        for seat, gateway in match.gateways.items():
            frame = gateway.control_frame
            obs, pilot = frame.observation, frame.source
            # Sequence numbers belong to a pilot, not to the physical seat.
            if last_source.get(seat) is not pilot:
                last_source[seat] = pilot
                last_request.pop(seat, None)
                touched_pass.pop(seat, None)
                touched_shot.pop(seat, None)
                dribbling.pop(seat, None)
                last_state.pop(seat, None)
            row = stats[seat]
            row["frames"] += 1
            row["visible_frames"] += int(obs.ball.visible)
            row["radio_frames"] += int(bool(obs.team_radio))
            elapsed = getattr(pilot, "decision_us", 0)
            if elapsed > 0:
                samples[seat].append(elapsed)
            upright = obs.proprio.upright_cos
            if seat not in down and upright < recovery.fall_upright_cos:
                down.add(seat)
                row["falls"] += 1
                write("fall", obs.sim_time, seat=seat)
            elif seat in down and upright >= recovery.ready_upright_cos:
                down.remove(seat)
                row["recoveries"] += 1
                write("upright", obs.sim_time, seat=seat)

            # The control frame retains the last request. Count its sequence once,
            # even if a rule or the recovery guard selected a different skill.
            request = frame.requested
            intent = getattr(pilot, "intent", None)
            receiver = getattr(pilot, "receiver", None)
            skill = frame.executing.skill if frame.executing else None
            if skill == "dribble":
                row["dribble_frames"] += 1
                if seat not in dribbling:
                    row["dribble_runs"] += 1
                    dribbling[seat] = False
            else:
                dribbling.pop(seat, None)
            state = (intent, receiver, skill, obs.ball.visible)
            if request is not None and last_request.get(seat) != request.seq:
                last_request[seat] = request.seq
                row[f"{request.skill}_requests"] += 1
                if request.skill == "shoot":
                    row["pass_requests"] += int(intent == "pass")
                    goal_x = (0.5 - match.engine.team_index(seat)) * match.field_length
                    distance = math.hypot(goal_x - ball_x, ball_y)
                    row["long_shot_requests"] += int(intent == "shoot" and distance > 6.0)
                    write("kick_request", obs.sim_time, seat=seat, seq=request.seq, intent=intent,
                          receiver=receiver, params=dict(request.params), executing=skill,
                          visible=obs.ball.visible, goal_distance_m=distance)
            if state != last_state.get(seat):
                write("state", obs.sim_time, seat=seat, intent=intent, receiver=receiver,
                      executing=skill, visible=obs.ball.visible, inbox=len(obs.team_radio))
                last_state[seat] = state
            if snapshot:
                positions[seat] = [round(x, 3) for x in obs.proprio.world_pose.as_tuple()]

        for seat, now in match.touches:
            if dribbling.get(seat) is False:
                dribbling[seat] = True
                stats[seat]["dribble_with_touch"] += 1
                write("dribble_contact", now, seat=seat, run=stats[seat]["dribble_runs"])
            if last_touch is None or last_touch[0] != seat or now - last_touch[1] > 0.25:
                stats[seat]["touches"] += 1
                stats[seat]["dribble_touches"] += int(seat in dribbling)
                write("touch", now, seat=seat, dribble=seat in dribbling)
            last_touch = seat, now
            if pending_pass:
                sender, receiver, start = pending_pass
                if now - start > 3.0:
                    pending_pass = None
                elif seat != sender:
                    stats[sender]["target_next_touch"] += int(seat == receiver)
                    write("next_touch", now, sender=sender, receiver=receiver, actual=seat)
                    pending_pass = None
            # Only count contact during the corresponding executed pass task.
            frame = match.gateways[seat].control_frame
            command = frame.executing
            if (command and command.skill == "shoot" and getattr(frame.source, "intent", None) == "pass"
                    and touched_pass.get(seat) != command.seq):
                pending_pass = seat, frame.source.receiver, now
                touched_pass[seat] = command.seq
                stats[seat]["pass_with_touch"] += 1
                write("pass_touch", now, sender=seat, receiver=frame.source.receiver, seq=command.seq)
            elif (command and command.skill == "shoot" and getattr(frame.source, "intent", None) == "shoot"
                  and touched_shot.get(seat) != command.seq):
                # A new shot can make contact within 250 ms of a dribble.
                touched_shot[seat] = command.seq
                stats[seat]["shot_with_touch"] += 1
                write("shot_touch", now, seat=seat, seq=command.seq)
        if report.referee_call:
            write("referee", report.sim_time, call=report.referee_call.to_payload(), score=report.score)
            last_touch = pending_pass = None
            dribbling.clear()
        if snapshot:
            # Poses come from pre-step observations; ball is sampled post-step.
            write("snapshot", report.sim_time, pre_step_poses=positions,
                  ball=[round(float(x), 3) for x in match.scene.ball_position()])
            next_snapshot += 1.0
            log.flush()

    wall = time.monotonic() - started
    return {
        "score": list(match.engine.score), "phase": match.engine.phase.value,
        "frames": match.runner.frame_count, "dt_s": match.dt_s,
        "sim_s": match.scene.sim_time, "wall_s": round(wall, 3),
        "restarts": Counter(call.restart for call in match.referee_calls if call.restart),
        "decision_us": timing([value for group in samples.values() for value in group]),
        "seats": {seat: {**row, "blind_frames": row["frames"] - row["visible_frames"],
                         "decision_us": timing(samples[seat])} for seat, row in stats.items()},
    }


def main():
    args = parse_args()
    from efc_starter_team import create_pilot
    from robots import discover
    from workbench.app import Workbench, WorkbenchConfig, seats_for_match

    arena_root = Path(os.environ.get("EFC_ARENA_DIR", ROOT.with_name("arena"))).resolve()
    selected = (1, 2) if args.opponent == "self" else (1 if args.side == "blue" else 2,)
    seats = seats_for_match(5, ai="all" if args.opponent == "chase" else "none",
                            pitch="stadium", kickoff_formation=True)
    args.output.mkdir(parents=True, exist_ok=True)
    config = WorkbenchConfig(
        seats=seats, pitch="stadium", duration_s=args.duration, team_radio=not args.no_radio,
        team_policies=dict.fromkeys(selected, create_pilot), record_analysis=True,
        ball_position=(0.0, 0.0, 0.11),
        record=args.output / "replay" if args.record else None,
    )
    with (args.output / "actions.jsonl").open("x", encoding="utf-8") as log:
        match = Workbench(discover(arena_root).get("t2"), config)
        try:
            summary = evaluate(match, log)
        finally:
            match.stop()
    summary["config"] = {**vars(args), "output": str(args.output), "opening_ball": config.ball_position}
    path = args.output / "summary.json"
    path.write_text(json.dumps(summary, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"{path} score={summary['score']} restarts={dict(summary['restarts'])} "
          f"wall_s={summary['wall_s']} decision_us={summary['decision_us']}")


if __name__ == "__main__":
    main()
