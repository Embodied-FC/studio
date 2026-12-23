"""T2 forward walking with a bounded residual over Arena's released gait."""

from __future__ import annotations

from importlib import import_module
import math
from pathlib import Path
from types import ModuleType
from typing import Sequence

import mujoco
import numpy as np

from .arena import Arena, Observation
from .dsl import TaskSpec, default_task
from .env import Outcome, VectorArenaEnv, fallen, upright
from .runtime_dsl import score_transition


WALK_COMMAND = (0.65, 0.0, 0.0)
WALK_PERIOD = 0.02
WALK_RESIDUAL_SCALE = 0.06
WALK_OBS_DIM = 77
WALK_ACTION_DIM = 31
_WALK_WEIGHT = "t2_walk_policy.pt"


def _walk_policy_source(arena: Arena) -> tuple[ModuleType, Path]:
    """Resolve the gait implementation and weights from the same Arena layout."""
    t2 = arena.arena_root / "robots/t2"
    if (t2 / "motion_bridge.py").is_file():
        bridge = import_module("robots.t2.motion_bridge")
        weights = bridge.policy_weight(_WALK_WEIGHT)
        return import_module("t2_motion.policies.t2_policy"), weights
    return import_module("robots.t2.policies.t2_policy"), t2 / "weights" / _WALK_WEIGHT


def _array(value: Sequence[float], size: int, label: str) -> np.ndarray:
    array = np.asarray(value, dtype=np.float64)
    if array.shape != (size,) or not np.isfinite(array).all():
        raise ValueError(f"{label} must contain {size} finite values")
    return array


def _body_frame(state: Observation) -> tuple[np.ndarray, float]:
    rotation = np.empty(9, dtype=np.float64)
    mujoco.mju_quat2Mat(rotation, state.root_quat)
    rotation = rotation.reshape(3, 3)
    yaw = math.atan2(rotation[1, 0], rotation[0, 0])
    return rotation.T, yaw


def walk_observation(
    state: Observation,
    *,
    standing_height: float,
    command: Sequence[float] = WALK_COMMAND,
) -> np.ndarray:
    """Assemble the 77 float32 inputs for a single T2 residual inference.

    The order is relative root height, projected gravity, body linear velocity
    / 2, body angular velocity / 5, absolute joint angles, joint rates / 10,
    requested (forward, lateral, yaw rate), then world heading (sin, cos).
    Joint blocks use the T2 actuator order. Ball and opponent state are absent.
    """
    if not math.isfinite(standing_height) or standing_height <= 0:
        raise ValueError("standing_height must be positive and finite")
    qpos = _array(state.joint_pos, WALK_ACTION_DIM, "joint positions")
    qvel = _array(state.joint_vel, WALK_ACTION_DIM, "joint velocities")
    inverse, yaw = _body_frame(state)
    return np.concatenate(
        (
            state.root_pos[2:3] / standing_height,
            -inverse[:, 2],
            (inverse @ state.root_linvel) / 2,
            (inverse @ state.root_angvel) / 5,
            qpos,
            qvel / 10,
            _array(command, 3, "walk command"),
            [math.sin(yaw), math.cos(yaw)],
        ),
        dtype=np.float32,
    )


class _WalkAssets:
    def __init__(self, arena: Arena) -> None:
        if arena.robot_name != "t2" or not math.isclose(arena.dt, WALK_PERIOD, abs_tol=1e-12):
            raise ValueError("Walk requires a T2 Arena and a 0.02 s control interval (substeps=10)")
        # Arena has already loaded and checked these packages against arena_root.
        policy, weights = _walk_policy_source(arena)
        profile = import_module("robots.t2.profile").T2_PROFILE
        if tuple(profile.actuator_names) != arena.action_names or arena.action_size != WALK_ACTION_DIM:
            raise ValueError("Walk requires the released T2 actuator order")
        if not callable(getattr(policy.torch.jit, "load", None)):
            raise RuntimeError("Arena's pretrained T2 walk requires a PyTorch build with torch.jit.load")
        contract = profile.policy_contracts["walk"]
        self.policy = policy._TorchScriptPolicy(
            weights, "cpu", contract.observation_frame_size * contract.history_steps,
            contract.action_size,
        )
        self.runtime = policy
        self.default = np.asarray(profile.default_joint_positions, dtype=np.float64)
        self.indices = np.asarray(profile.policy_joint_indices, dtype=np.intp)
        self.reference = self.default[self.indices].copy()
        for name in ("left_knee_pitch_joint", "right_knee_pitch_joint"):
            self.reference[profile.policy_joint_names.index(name)] = 0.05


class WalkController:
    """Convert one T2 frame and residual action into absolute joint targets.

    Receives one frame per 50 Hz tick. Each robot needs its own controller;
    call reset() whenever its physics resets. Zero residual gives the frozen
    normal walk controller from Arena.
    """

    def __init__(
        self,
        arena: Arena,
        *,
        residual_scale: float = WALK_RESIDUAL_SCALE,
        _assets: _WalkAssets | None = None,
    ) -> None:
        if not math.isfinite(residual_scale) or residual_scale <= 0:
            raise ValueError("residual_scale must be positive and finite")
        self.residual_scale = residual_scale
        self._assets = _WalkAssets(arena) if _assets is None else _assets
        runtime = self._assets.runtime
        self._controller = runtime._WalkController(
            self._assets.policy, runtime.MAX_COMMAND, runtime.MIN_COMMAND,
            runtime.MAX_COMMAND_RATE, repeat_first_frame=False,
        )
        self.reset()

    def reset(self) -> None:
        self._controller.reset()
        self._target = self._assets.default.copy()
        self._first_pose: np.ndarray | None = None
        self._tick = 0

    def target(
        self,
        state: Observation,
        action: Sequence[float],
        command: Sequence[float] = WALK_COMMAND,
    ) -> np.ndarray:
        angles = _array(state.joint_pos, WALK_ACTION_DIM, "joint positions")
        rates = _array(state.joint_vel, WALK_ACTION_DIM, "joint velocities")
        residual = np.clip(_array(action, WALK_ACTION_DIM, "walk action"), -1, 1)
        requested = _array(command, 3, "walk command")
        inverse, yaw = _body_frame(state)
        assets = self._assets
        runtime = assets.runtime
        scale = runtime.POLICY_ACTION_SCALE
        if self._first_pose is None:
            self._first_pose = angles.copy()
        previous = np.clip((self._target[assets.indices] - assets.reference) / scale, -10, 10)
        self._controller.update_shared(
            angles[assets.indices] - assets.reference, rates[assets.indices],
            inverse @ state.root_angvel, -inverse[:, 2], previous,
        )
        raw = self._controller.infer(requested, yaw)
        nominal = assets.default.copy()
        nominal[assets.indices] = assets.reference + scale * raw
        nominal = nominal.astype(np.float32)
        self._tick += 1
        if self._tick <= runtime.WALK_TAKEOVER_STEPS:
            alpha = runtime._smoothstep(self._tick / runtime.WALK_TAKEOVER_STEPS)
            nominal = self._first_pose + alpha * (nominal - self._first_pose)
        result = np.asarray(nominal + self.residual_scale * residual, dtype=np.float32)
        self._target = result.astype(np.float64)
        return result


class Walk:
    """Walk forward along a straight lane to the finish without falling."""

    def __init__(self, standing_height: float, spec: TaskSpec | None = None) -> None:
        self.standing_height = standing_height
        self._rules = spec or default_task("t2/walk")
        if self._rules.task != "t2/walk":
            raise ValueError("Walk requires a t2/walk task")
        p = self._rules.command.params
        self.command = (p["forward"], p["lateral"], p["yaw_rate"])
        self.residual_scale = self._rules.action.params["scale"]

    def reset(
        self, arena: Arena, data: mujoco.MjData, rng: np.random.Generator
    ) -> Observation:
        return arena.reset(
            robot_xy=(0.0, float(rng.uniform(-0.12, 0.12))),
            robot_yaw=float(rng.uniform(-0.10, 0.10)),
            ball_xy=(0.0, 3.0),
            data=data,
        )

    def observe(self, state: Observation) -> np.ndarray:
        return walk_observation(state, standing_height=self.standing_height, command=self.command)

    def evaluate(
        self, previous: Observation, current: Observation, action: np.ndarray
    ) -> Outcome:
        x, y, _ = current.root_pos

        def predicate(kind, params):
            if kind == "fall":
                return fallen(current, self.standing_height, params["height_ratio"], params["min_up_z"])
            if kind == "out_of_bounds":
                return abs(y) > params["half_width"] or x < params["min_x"]
            if kind == "finish":
                return x >= params["x"]
            raise ValueError(f"unsupported walk termination {kind!r}")

        def feature(kind, params):
            if kind == "forward_progress":
                return float(x - previous.root_pos[0])
            if kind == "velocity_tracking":
                inverse, _ = _body_frame(current)
                vx, vy, _ = inverse @ current.root_linvel
                error = (vx - self.command[0]) ** 2 + (vy - self.command[1]) ** 2
                return math.exp(-error / params["variance"])
            if kind == "action_effort":
                return float(np.mean(action**2))
            if kind == "upright":
                return upright(current)
            raise ValueError(f"unsupported walk reward {kind!r}")

        return Outcome(*score_transition(self._rules, predicate, feature))


class WalkEnv(VectorArenaEnv):
    """Vectorized 50 Hz T2 walking task with independent gait memory per lane."""

    task_id = "t2/walk"

    def __init__(
        self,
        num_envs: int = 1,
        workers: int = 1,
        seed: int | None = None,
        horizon: int = 250,
        *,
        arena_root: str | Path | None = None,
        robot: str = "t2",
        substeps: int = 10,
        spec: TaskSpec | None = None,
    ) -> None:
        arena = Arena(arena_root, robot=robot, substeps=substeps)
        assets = _WalkAssets(arena)
        task = Walk(float(arena.reset().root_pos[2]), spec)
        if np.any(np.less(task.command, assets.runtime.MIN_COMMAND)) or np.any(
            np.greater(task.command, assets.runtime.MAX_COMMAND)
        ):
            raise ValueError("velocity command is outside the installed T2 base policy limits")
        super().__init__(arena, task, num_envs, workers, seed, horizon)
        self._controllers = [
            WalkController(arena, residual_scale=task.residual_scale, _assets=assets)
            for _ in range(self.num_envs)
        ]

    def _reset_one(self, index: int) -> Observation:
        state = super()._reset_one(index)
        self._controllers[index].reset()
        return state

    def _advance(self, actions: np.ndarray) -> None:
        targets = [
            controller.target(state, action, self.task.command)
            for controller, state, action in zip(self._controllers, self._states, actions, strict=True)
        ]
        step_time = float(self.arena.model.opt.timestep)
        for _ in range(self.substeps):
            for target, data in zip(targets, self.pool.data, strict=True):
                self.arena.apply_joint_target(target, data=data)
                self.arena.apply_turf_drag(data=data, duration=step_time)
            self.pool.step(1)
