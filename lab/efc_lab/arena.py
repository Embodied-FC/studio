"""Single-robot MuJoCo scene built from a sibling EFC Arena source checkout."""

from __future__ import annotations

from dataclasses import dataclass
from importlib import import_module
import math
from numbers import Integral
import os
from pathlib import Path
import sys
from typing import TYPE_CHECKING, Sequence

import mujoco
import numpy as np

if TYPE_CHECKING:
    from robocup_core.backends.mujoco.scene import MujocoScene


@dataclass(frozen=True, slots=True)
class Observation:
    """Snapshot in SI units; Cartesian vectors are world-frame, quaternion is wxyz."""

    time: float
    root_pos: np.ndarray
    root_quat: np.ndarray
    root_linvel: np.ndarray
    root_angvel: np.ndarray
    joint_pos: np.ndarray
    joint_vel: np.ndarray
    ball_pos: np.ndarray
    ball_vel: np.ndarray
    ball_contact: bool


def _arena_modules(arena_root: str | Path | None, robot: str):
    default = Path(__file__).resolve().parents[3] / "arena"
    root = Path(arena_root or os.environ.get("EFC_ARENA_ROOT") or default).expanduser().resolve()
    paths = ("robocup_core/backends/mujoco/scene.py", f"robots/{robot}/profile.py")
    if not all((root / path).is_file() for path in paths):
        raise FileNotFoundError(
            f"No compatible EFC Arena checkout at {root}. Set EFC_ARENA_ROOT to the Arena source directory."
        )
    # Arena uses top-level packages; refuse to mix code from two checkouts.
    for package in ("robocup_core", "robots"):
        loaded = sys.modules.get(package)
        if loaded is not None:
            source = getattr(loaded, "__file__", None)
            if source is None or Path(source).resolve().parent != root / package:
                raise ImportError(f"{package} is already loaded from {source}; requested Arena at {root}")
    sys.path.insert(0, str(root))
    try:
        scene = import_module("robocup_core.backends.mujoco.scene")
        plugin = import_module(f"robots.{robot}")
        hardware_asset = getattr(plugin, "hardware_asset", None)
        if hardware_asset is not None:
            asset = hardware_asset(root)
        else:
            registry = import_module("robocup_core.robot.assets.registry")
            profile = getattr(import_module(f"robots.{robot}.profile"), f"{robot.upper()}_PROFILE")
            # Older Arena requires a Path even though the scene uses no policies.
            asset = registry.RobotAsset(profile, root, root / "robots" / robot / "weights")
    finally:
        sys.path.pop(0)
    return root, scene, asset


def _vector(value: Sequence[float] | np.ndarray, size: int, label: str) -> np.ndarray:
    result = np.asarray(value, dtype=np.float64)
    if result.shape != (size,) or not np.isfinite(result).all():
        raise ValueError(f"{label} must contain {size} finite values (shape ({size},))")
    return result


def _read_observation(
    state: mujoco.MjData,
    *,
    root_pos_addr: int,
    root_vel_addr: int,
    joint_pos_addr: np.ndarray,
    joint_vel_addr: np.ndarray,
    ball_pos_addr: int,
    ball_vel_addr: int,
    ball_contact: bool,
) -> Observation:
    qpos, qvel = state.qpos, state.qvel
    root_quat = qpos[root_pos_addr + 3 : root_pos_addr + 7].copy()
    root_angvel = np.empty(3, dtype=np.float64)
    # MuJoCo free-joint angular velocities are reported in the body frame.
    mujoco.mju_rotVecQuat(root_angvel, qvel[root_vel_addr + 3 : root_vel_addr + 6], root_quat)
    return Observation(
        time=float(state.time),
        root_pos=qpos[root_pos_addr : root_pos_addr + 3].copy(),
        root_quat=root_quat,
        root_linvel=qvel[root_vel_addr : root_vel_addr + 3].copy(),
        root_angvel=root_angvel,
        joint_pos=qpos[joint_pos_addr],
        joint_vel=qvel[joint_vel_addr],
        ball_pos=qpos[ball_pos_addr : ball_pos_addr + 3].copy(),
        ball_vel=qvel[ball_vel_addr : ball_vel_addr + 3].copy(),
        ball_contact=ball_contact,
    )


def scene_observation(scene: MujocoScene, seat: str, *, ball_contact: bool = False) -> Observation:
    """Read a seat and ball from an existing Arena scene without mutating it.

    Pass the seat's contact event if the calling match loop tracks contacts.
    """
    binding = scene.plant(seat).binding
    if scene.ball_body_id is None:
        raise ValueError("scene has no ball")
    ball_joint = int(scene.model.body_jntadr[scene.ball_body_id])
    return _read_observation(
        scene.data,
        root_pos_addr=binding.root_qpos_address,
        root_vel_addr=binding.root_qvel_address,
        joint_pos_addr=np.asarray(binding.qpos_addresses, dtype=np.intp),
        joint_vel_addr=np.asarray(binding.qvel_addresses, dtype=np.intp),
        ball_pos_addr=int(scene.model.jnt_qposadr[ball_joint]),
        ball_vel_addr=int(scene.model.jnt_dofadr[ball_joint]),
        ball_contact=ball_contact,
    )


class Arena:
    """Arena MJCF, floor and ball with a normalized low-level action interface.

    Each action specifies a joint-position offset from the Arena reset pose.
    A zero action requests that pose; it does not enable a balance policy.
    The PD effort and horizontal turf force are sampled at the control rate
    and kept in MjData for the same number of native substeps in scalar or Pool mode.
    """

    def __init__(
        self,
        arena_root: str | Path | None = None,
        *,
        robot: str = "t2",
        substeps: int = 10,
        action_scale: float = 0.45,
    ) -> None:
        if isinstance(substeps, bool) or not isinstance(substeps, Integral) or substeps < 1:
            raise ValueError("substeps must be a positive integer")
        if not math.isfinite(action_scale) or action_scale <= 0.0:
            raise ValueError("action_scale must be positive and finite")
        if robot not in {"t1", "t2"}:
            raise ValueError(f"unsupported Arena robot {robot!r}; choose 't1' or 't2'")
        self.arena_root, self._scene_module, asset = _arena_modules(arena_root, robot)
        profile = asset.profile
        self.model_path = asset.model_path
        self.robot_name = robot
        self.substeps = int(substeps)
        self.action_scale = float(action_scale)
        self.ball_radius = float(self._scene_module.BALL_RADIUS_M)
        self.ball_mass = float(self._scene_module.BALL_MASS_KG)

        scene = self._scene_module.MujocoScene(timestep=profile.physics_timestep)
        scene.add_robot(asset, robot_id="learner")
        scene.add_ball()
        try:
            scene.build()
        except (ValueError, OSError) as exc:
            raise RuntimeError(
                f"Cannot build Arena robot/ball from {self.model_path}: {exc}. "
                f"Check that the model and mesh assets are present (git -C {self.arena_root} lfs pull)."
            ) from exc
        self.model, self.data = scene.model, scene.data
        self.dt = self.substeps * float(self.model.opt.timestep)

        binding = scene.plant("learner").binding
        self.action_names = tuple(profile.actuator_names)
        self.action_size = len(self.action_names)
        self._default_joints = np.asarray(profile.default_joint_positions, dtype=np.float64)
        self._kp = np.asarray(profile.kp, dtype=np.float64)
        self._kd = np.asarray(profile.kd, dtype=np.float64)
        self._reset_base_height = float(profile.reset_base_height)
        self._actuator = np.asarray(binding.actuator_ids, dtype=np.intp)
        self._joint_pos = np.asarray(binding.qpos_addresses, dtype=np.intp)
        self._joint_vel = np.asarray(binding.qvel_addresses, dtype=np.intp)
        joints = np.asarray(binding.joint_ids, dtype=np.intp)
        joint_limits = self.model.jnt_range[joints]
        joint_limited = self.model.jnt_limited[joints].astype(bool)
        self._joint_low = np.where(joint_limited, joint_limits[:, 0], -np.inf)
        self._joint_high = np.where(joint_limited, joint_limits[:, 1], np.inf)
        ctrl_limits = self.model.actuator_ctrlrange[self._actuator]
        ctrl_limited = self.model.actuator_ctrllimited[self._actuator].astype(bool)
        self._ctrl_low = np.where(ctrl_limited, ctrl_limits[:, 0], -np.inf)
        self._ctrl_high = np.where(ctrl_limited, ctrl_limits[:, 1], np.inf)
        self._root_pos = binding.root_qpos_address
        self._root_vel = binding.root_qvel_address
        self.robot_root_body_id = binding.root_body_id
        assert scene.ball_body_id is not None
        self.ball_body_id = scene.ball_body_id
        ball_joint = int(self.model.body_jntadr[self.ball_body_id])
        self._ball_pos = int(self.model.jnt_qposadr[ball_joint])
        self._ball_vel = int(self.model.jnt_dofadr[ball_joint])
        self._geom_root = self.model.body_rootid[self.model.geom_bodyid]
        self.reset()

    def _state(self, data: mujoco.MjData | None) -> mujoco.MjData:
        if data is None:
            return self.data
        if data.model is not self.model:
            raise ValueError("data must be created from this Arena.model")
        return data

    def reset(
        self,
        *,
        robot_xy: tuple[float, float] = (0.0, 0.0),
        robot_yaw: float = 0.0,
        ball_xy: tuple[float, float] = (0.55, 0.0),
        ball_velocity: tuple[float, float, float] = (0.0, 0.0, 0.0),
        data: mujoco.MjData | None = None,
    ) -> Observation:
        """Reset the complete selected state; robot and ball spawns are world XY."""
        state = self._state(data)
        x, y = _vector(robot_xy, 2, "robot_xy")
        bx, by = _vector(ball_xy, 2, "ball_xy")
        velocity = _vector(ball_velocity, 3, "ball_velocity")
        if not math.isfinite(robot_yaw):
            raise ValueError("robot_yaw must be finite")
        half_yaw = robot_yaw / 2
        mujoco.mj_resetData(self.model, state)
        state.qpos[self._root_pos : self._root_pos + 7] = (
            x, y, self._reset_base_height, math.cos(half_yaw), 0., 0., math.sin(half_yaw),
        )
        state.qpos[self._joint_pos] = self._default_joints
        state.qpos[self._ball_pos : self._ball_pos + 7] = (bx, by, self.ball_radius, 1., 0., 0., 0.)
        state.qvel[self._ball_vel : self._ball_vel + 3] = velocity
        mujoco.mj_forward(self.model, state)
        return self._snapshot(state)

    def apply_action(
        self, action: Sequence[float] | np.ndarray, data: mujoco.MjData | None = None,
    ) -> None:
        """Prepare controls and applied forces, without advancing the state."""
        state = self._state(data)
        normalized = np.clip(_vector(action, self.action_size, "action"), -1.0, 1.0)
        self._write_joint_effort(self._default_joints + self.action_scale * normalized, state)
        self._write_turf_force(state, self.dt)

    def apply_joint_target(
        self, target: Sequence[float] | np.ndarray, data: mujoco.MjData | None = None,
    ) -> None:
        """Sample the Arena PD controller at absolute joint positions in radians."""
        state = self._state(data)
        self._write_joint_effort(_vector(target, self.action_size, "target"), state)

    def clip_joint_target(self, target: np.ndarray) -> np.ndarray:
        return np.clip(target, self._joint_low, self._joint_high)

    def _write_joint_effort(self, target: np.ndarray, state: mujoco.MjData) -> None:
        clipped = self.clip_joint_target(target)
        effort = self._kp * (clipped - state.qpos[self._joint_pos]) - self._kd * state.qvel[self._joint_vel]
        if not (self.model.opt.disableflags & mujoco.mjtDisableBit.mjDSBL_CLAMPCTRL):
            effort = np.clip(effort, self._ctrl_low, self._ctrl_high)
        state.ctrl[self._actuator] = effort

    def apply_turf_drag(
        self, data: mujoco.MjData | None = None, *, duration: float | None = None,
    ) -> None:
        """Sample horizontal turf drag for a known duration of native integration."""
        state = self._state(data)
        duration = self.dt if duration is None else float(duration)
        if not math.isfinite(duration) or duration <= 0.0:
            raise ValueError("duration must be positive and finite")
        self._write_turf_force(state, duration)

    def _write_turf_force(self, state: mujoco.MjData, duration: float) -> None:
        # Same turf law as Arena, sampled once per control window; cap the
        # sample's impulse so the held drag alone cannot reverse the ball.
        scene = self._scene_module
        velocity = state.qvel[self._ball_vel : self._ball_vel + 2]
        speed = math.hypot(*velocity)
        force = state.xfrc_applied[self.ball_body_id, :3]
        if speed > scene.BALL_DRAG_VEL_MIN:
            accel = scene.BALL_DRAG_MU0 * scene.BALL_DRAG_G + scene.BALL_DRAG_K / (
                speed + scene.BALL_DRAG_EPSILON
            ) ** 0.43
            magnitude = min(scene.BALL_DRAG_MASS * accel, self.ball_mass * speed / duration)
            force[:2] = -magnitude / speed * velocity
            force[2] = 0.0
        else:
            force[:] = 0.0

    def step(
        self, action: Sequence[float] | np.ndarray, data: mujoco.MjData | None = None,
    ) -> Observation:
        state = self._state(data)
        self.apply_action(action, state)
        mujoco.mj_step(self.model, state, nstep=self.substeps)
        return self.observe(state)

    def observe(self, data: mujoco.MjData | None = None) -> Observation:
        """Read the current frame after any scalar or Pool integration."""
        state = self._state(data)
        # mj_step integrates the generalized state after computing contacts.
        # Refresh positions so contact refers to the same instant as qpos.
        mujoco.mj_fwdPosition(self.model, state)
        return self._snapshot(state)

    def _snapshot(self, data: mujoco.MjData) -> Observation:
        ball_contact = False
        for contact in data.contact:
            if contact.efc_address >= 0 and min(contact.geom1, contact.geom2) >= 0:
                root1, root2 = self._geom_root[contact.geom1], self._geom_root[contact.geom2]
                if (root1 == self.ball_body_id and root2 == self.robot_root_body_id) or (
                    root2 == self.ball_body_id and root1 == self.robot_root_body_id
                ):
                    ball_contact = True
                    break
        return _read_observation(
            data,
            root_pos_addr=self._root_pos,
            root_vel_addr=self._root_vel,
            joint_pos_addr=self._joint_pos,
            joint_vel_addr=self._joint_vel,
            ball_pos_addr=self._ball_pos,
            ball_vel_addr=self._ball_vel,
            ball_contact=ball_contact,
        )
