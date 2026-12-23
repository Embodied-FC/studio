"""Run an exported Lab walk actor in Arena's native headless match."""

from __future__ import annotations

import argparse
import hashlib
from importlib import import_module
import json
import math
from pathlib import Path
import sys
from time import perf_counter
from typing import TYPE_CHECKING

import numpy as np
import torch

from .arena import Arena, scene_observation
from .walk import WALK_COMMAND, WALK_PERIOD, WalkController, walk_observation

if TYPE_CHECKING:
    from robocup_core.contracts import RobotCapabilities, SeatObservation, SkillReceipt


SEAT = "blue_1"
OPPONENT = "red_1"
PILOT_ID = "lab:exported-walk"
CONTROL_DT_S = WALK_PERIOD


class _WalkPilot:
    """Drive one match gateway using a fresh Arena state at each control tick."""

    def __init__(self, actor, controller, scene, arena: Arena, *, standing_height: float) -> None:
        from robocup_core.contracts import PilotIdentity, PilotKind

        self.identity = PilotIdentity(PILOT_ID, PilotKind.RL_POLICY, "Lab exported walk")
        self.actor = actor
        self.controller = controller
        self.scene = scene
        self.arena = arena
        self.standing_height = standing_height
        self.action_dim = arena.action_size
        self.observation_dim = 0
        self.actor_ticks = 0
        self.max_abs_action = 0.0
        self._generation: int | None = None
        self._control_enabled = False

    def on_claimed(self, capabilities: RobotCapabilities) -> None:
        if capabilities.robot_id != SEAT or "raw_joint" not in capabilities.skills:
            raise ValueError(f"the Lab actor requires raw_joint authority on {SEAT}")
        self.controller.reset()

    def on_released(self, reason: str) -> None:
        self._generation = None
        self._control_enabled = False
        self.controller.reset()

    def poll_command(self, observation: SeatObservation, receipt: SkillReceipt | None):
        from robocup_core.contracts import SkillCommand

        if (
            not observation.can_act or observation.match.paused
            or (receipt is not None and receipt.skill == "get_up" and not receipt.terminal)
        ):
            self._control_enabled = False
            return None
        if not self._control_enabled or self._generation != observation.match.generation:
            self.controller.reset()
        self._control_enabled = True
        self._generation = observation.match.generation

        state = scene_observation(self.scene, SEAT)
        features = walk_observation(state, standing_height=self.standing_height, command=WALK_COMMAND)
        self.observation_dim = int(features.size)
        try:
            with torch.no_grad():
                action = self.actor(torch.from_numpy(features).unsqueeze(0))
        except (AssertionError, ValueError, RuntimeError) as exc:
            raise ValueError(
                f"exported walk actor could not run on a float32 [1, {self.observation_dim}] observation: {exc}"
            ) from exc
        if not isinstance(action, torch.Tensor) or action.shape != (1, self.action_dim):
            raise ValueError(f"exported walk actor must return a tensor of shape [1, {self.action_dim}]")
        if action.dtype != torch.float32 or action.device.type != "cpu" or not torch.isfinite(action).all():
            raise ValueError("exported walk actor must return finite CPU float32 actions")
        action = action[0].numpy()
        magnitude = float(np.max(np.abs(action)))
        if magnitude > 1.000001:
            raise ValueError("exported walk actor actions must be normalized to [-1, 1]")

        target = self.arena.clip_joint_target(self.controller.target(state, action, command=WALK_COMMAND))
        self.actor_ticks += 1
        self.max_abs_action = max(self.max_abs_action, magnitude)
        return SkillCommand(
            "raw_joint", self.actor_ticks, {"q_des": target.tolist()},
            issuer=self.identity.pilot_id, timeout_s=2 * CONTROL_DT_S,
        )

    def invalidate_controller(self) -> None:
        """Reset the walk history before resuming from an Arena override."""
        self._control_enabled = False


def _workbench(arena_root: Path):
    existing = sys.modules.get("workbench")
    if existing is not None:
        source = getattr(existing, "__file__", None)
        if source is None or Path(source).resolve().parent != arena_root / "workbench":
            raise ImportError(f"workbench is already loaded from {source}; requested Arena at {arena_root}")
    sys.path.insert(0, str(arena_root))
    try:
        return import_module("workbench.app")
    finally:
        sys.path.pop(0)


def run_match(
    actor_pt2: str | Path | None = None,
    *,
    team: str | Path | None = None,
    arena_root: str | Path | None = None,
    seconds: float = 5.0,
    output: str | Path | None = None,
    record: str | Path | None = None,
    capture_trajectory: bool = False,
) -> dict:
    """Play a timed 1v1 through Workbench, using a fixed forward command for the Lab actor."""

    if (actor_pt2 is None) == (team is None):
        raise ValueError("supply exactly one of actor_pt2 and team")
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("seconds must be positive and finite")
    package = None
    skill_name = "walk"
    if team is not None:
        from .studio import load_team

        package = load_team(team)
        actor_pt2 = package.policy
        skill_name = package.name
    assert actor_pt2 is not None
    actor_path = Path(actor_pt2).expanduser().resolve(strict=True)
    output_path = None if output is None else Path(output).expanduser().resolve()
    record_path = None if record is None else Path(record).expanduser().resolve()
    if output_path == actor_path or (team is not None and output_path == Path(team).expanduser().resolve()):
        raise ValueError("output must be a separate match report path")
    if output_path is not None and record_path is not None and output_path.is_relative_to(record_path):
        raise ValueError("the match report must be outside the replay directory")
    if record_path is not None and record_path.exists() and (
        not record_path.is_dir() or any(record_path.iterdir())
    ):
        raise ValueError("record must be a fresh or empty replay directory")
    if actor_path.suffix.lower() != ".pt2":
        raise ValueError("the match actor must be a torch.export .pt2")

    # This adapter supplies the same robot/action contract as training. Only
    # Workbench owns and steps the actual multiplayer scene.
    lab_arena = Arena(arena_root, robot="t2")
    if package is not None:
        from .contract import validate_walk_manifest

        validate_walk_manifest(package.path, lab_arena)
    with actor_path.open("rb") as stream:
        policy_sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
        if package is not None and policy_sha256 != package.sha256:
            raise ValueError("the actor no longer matches the Studio team")
        stream.seek(0)
        actor = torch.export.load(stream).module()

    arena_root = lab_arena.arena_root
    controller = WalkController(lab_arena)
    workbench_module = _workbench(arena_root)
    asset = import_module("robots").discover(arena_root).get("t2")
    ticks = max(2, round(seconds / CONTROL_DT_S))
    # MatchEngine checks the clock before each tick's command. Put the end
    # between two discrete control times to make the last tick unambiguous.
    config = workbench_module.WorkbenchConfig(
        seats=workbench_module.seats_for_match(1, ai="red"),
        dt_s=CONTROL_DT_S, duration_s=(ticks - 0.5) * CONTROL_DT_S, record=record_path,
    )
    workbench = workbench_module.Workbench(asset, config)
    try:
        from robocup_core.robot.recovery_guard import RecoveryConfig

        if not math.isclose(workbench.dt_s, CONTROL_DT_S, abs_tol=1e-9):
            raise RuntimeError(f"the walk actor requires 50 Hz control, got {workbench.dt_s:.6f}s")
        pilot = _WalkPilot(
            actor, controller, workbench.scene, lab_arena,
            standing_height=asset.profile.reset_base_height,
        )
        gateway = workbench.gateways[SEAT]
        if not gateway.claim(pilot):
            raise RuntimeError(f"Arena refused authority on {SEAT}")
        executed_ticks = opponent_ticks = recovery_ticks = touch_substeps = 0
        start = scene_observation(workbench.scene, SEAT)
        trajectory = [[float(start.time), *start.root_pos[:2].tolist()]] if capture_trajectory else None
        min_ball_distance = math.dist(start.root_pos[:2], start.ball_pos[:2])
        min_height = float(start.root_pos[2])
        min_upright = 1.0
        fall_threshold = RecoveryConfig().fall_upright_cos
        below_fall_threshold_ticks = 0
        first_below_fall_threshold_s = None
        started = perf_counter()
        for _ in range(ticks):
            gateway.heartbeat()
            report = workbench.tick()
            frame = gateway.control_frame
            command = frame.executing
            if (
                frame.source is pilot
                and command is not None
                and command.skill == "raw_joint"
                and command.issuer == PILOT_ID
                and command.seq == pilot.actor_ticks
            ):
                executed_ticks += 1
            else:
                pilot.invalidate_controller()
            recovery_ticks += int(command is not None and command.skill == "get_up")
            opponent = workbench.gateways[OPPONENT].control_frame
            opponent_ticks += int(
                opponent.source is workbench.pilots[OPPONENT]
                and opponent.executing is not None
                and opponent.executing.skill in {"chase", "shoot"}
            )
            touch_substeps += sum(seat == SEAT for seat, _ in workbench.touches)
            state = scene_observation(workbench.scene, SEAT)
            if trajectory is not None:
                trajectory.append([float(state.time), *state.root_pos[:2].tolist()])
            min_height = min(min_height, float(state.root_pos[2]))
            min_ball_distance = min(min_ball_distance, math.dist(state.root_pos[:2], state.ball_pos[:2]))
            # World Z component of the root's local up-axis for a wxyz quaternion.
            upright = float(1.0 - 2.0 * np.square(state.root_quat[1:3]).sum())
            min_upright = min(min_upright, upright)
            if upright < fall_threshold:
                below_fall_threshold_ticks += 1
                if first_below_fall_threshold_s is None:
                    first_below_fall_threshold_s = report.sim_time
        if report.phase.value != "finished" or report.frame_index != ticks:
            raise RuntimeError("Arena did not complete the scheduled match")
        if executed_ticks == 0 or opponent_ticks == 0:
            raise RuntimeError(
                f"Arena match lacked executed controls (actor: {executed_ticks}, opponent: {opponent_ticks})"
            )

        physics_dt = float(workbench.scene.model.opt.timestep)
        lab_physics_dt = float(lab_arena.model.opt.timestep)
        result = {
            "backend": "arena-workbench-mujoco",
            "evaluation_domain": "sim-to-sim",
            "arena_root": str(arena_root),
            "seat": SEAT,
            "pilot": PILOT_ID,
            "opponent": OPPONENT,
            "opponent_strategy": "chase",
            "skill_name": skill_name,
            "policy": str(actor_path),
            "policy_sha256": policy_sha256,
            "requested_seconds": seconds,
            "sim_time_s": report.sim_time,
            "wall_time_s": perf_counter() - started,
            "control_dt_s": workbench.dt_s,
            "physics_dt_s": physics_dt,
            "physics_substeps": workbench.decimation,
            "field": {"length_m": workbench.field_length, "width_m": workbench.field_width},
            "lab_physics_reference": {
                "physics_dt_s": lab_physics_dt,
                "physics_substeps": lab_arena.substeps,
                "control_dt_s": lab_arena.dt,
                "validated_team_manifest": package is not None,
            },
            "physics_timing_differs_from_lab": (
                not math.isclose(physics_dt, lab_physics_dt, abs_tol=1e-9)
                or workbench.decimation != lab_arena.substeps
            ),
            "frames": report.frame_index,
            "phase": report.phase.value,
            "score": list(report.score),
            "referee_calls": len(workbench.referee_calls),
            "actor_ticks": pilot.actor_ticks,
            "executed_ticks": executed_ticks,
            "opponent_ticks": opponent_ticks,
            "recovery_ticks": recovery_ticks,
            "observation_dim": pilot.observation_dim,
            "action_dim": pilot.action_dim,
            "max_abs_action": pilot.max_abs_action,
            "walk_command": list(map(float, WALK_COMMAND)),
            "start_xy_m": start.root_pos[:2].tolist(),
            "final_xy_m": state.root_pos[:2].tolist(),
            "forward_displacement_m": float(state.root_pos[0] - start.root_pos[0]),
            "min_base_height_m": min_height,
            "min_upright_cos": min_upright,
            "fall_upright_cos_threshold": fall_threshold,
            "below_fall_threshold_ticks": below_fall_threshold_ticks,
            "first_below_fall_threshold_s": first_below_fall_threshold_s,
            "min_ball_distance_m": min_ball_distance,
            "touch_substeps": touch_substeps,
            "record": None if record_path is None else str(record_path),
        }
        if trajectory is not None:
            result["trajectory"] = trajectory
    finally:
        workbench.stop()
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("actor", nargs="?", type=Path, help="Lab torch.export actor (.pt2)")
    parser.add_argument("--team", type=Path, help="Studio-created team.json")
    parser.add_argument("--arena-root", type=Path)
    parser.add_argument("--seconds", type=float, default=5.0)
    parser.add_argument("--output", type=Path, help="write a JSON match report")
    parser.add_argument("--record", type=Path, help="write a native Arena replay bundle")
    args = parser.parse_args()
    try:
        result = run_match(
            args.actor, team=args.team, arena_root=args.arena_root, seconds=args.seconds,
            output=args.output, record=args.record,
        )
        print(json.dumps(result, indent=2, allow_nan=False))
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
