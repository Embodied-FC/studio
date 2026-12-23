"""Task logic and batched MuJoCo environments for training."""

from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

import mujoco
import numpy as np

from .arena import Arena, Observation
from .dsl import TaskSpec, default_task
from .pool import Pool
from .runtime_dsl import score_transition


@dataclass(frozen=True, slots=True)
class Outcome:
    reward: float
    reason: str = "running"
    is_success: bool = False


def upright(state: Observation) -> float:
    _, qx, qy, _ = state.root_quat
    return float(1 - 2 * (qx * qx + qy * qy))


def fallen(state: Observation, standing_height: float, height_ratio: float, min_up_z: float) -> bool:
    return state.root_pos[2] < height_ratio * standing_height or upright(state) < min_up_z


class Task(Protocol):
    """A task defines the starting state, policy input, and transition score."""

    def reset(
        self, arena: Arena, data: mujoco.MjData, rng: np.random.Generator
    ) -> Observation: ...

    def observe(self, state: Observation) -> np.ndarray: ...

    def evaluate(
        self,
        previous: Observation,
        current: Observation,
        action: np.ndarray,
    ) -> Outcome: ...


@dataclass(frozen=True, slots=True)
class Dribble:
    ball_radius: float
    standing_height: float
    half_length: float = 1.5
    half_width: float = 1.2
    goal_half_width: float = 0.6
    goal_height: float = 1.0
    spec: TaskSpec | None = field(default=None, repr=False)
    _rules: TaskSpec = field(init=False, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "_rules", self.spec or default_task("t2/dribble"))
        if self.spec is not None:
            if self.spec.task != "t2/dribble":
                raise ValueError("Dribble requires a t2/dribble task")
            for key in ("half_length", "half_width", "goal_half_width", "goal_height"):
                object.__setattr__(self, key, self.spec.command.params[key])

    def reset(
        self, arena: Arena, data: mujoco.MjData, rng: np.random.Generator
    ) -> Observation:
        robot_xy = rng.uniform((-0.55, -0.35), (-0.25, 0.35))
        ball_xy = robot_xy + rng.uniform((0.45, -0.16), (0.72, 0.16))
        return arena.reset(
            robot_xy=robot_xy,
            robot_yaw=float(rng.uniform(-0.18, 0.18)),
            ball_xy=ball_xy,
            data=data,
        )

    def observe(self, state: Observation) -> np.ndarray:
        goal_delta = np.array([self.half_length, 0.0]) - state.root_pos[:2]
        ball_delta = state.ball_pos - state.root_pos
        return np.concatenate(
            (
                state.root_pos[2:3] / self.standing_height,
                state.root_quat,
                state.root_linvel / 2,
                state.root_angvel / 5,
                state.joint_pos,
                state.joint_vel / 10,
                ball_delta,
                state.ball_vel / 3,
                goal_delta,
                [float(state.ball_contact)],
            ),
            dtype=np.float32,
        )

    def _ball_to_goal(self, state: Observation) -> float:
        # Target the goal centre on the side that the entire ball must reach.
        x, y = state.ball_pos[:2]
        return float(np.hypot(max(0.0, self.half_length + self.ball_radius - x), y))

    def evaluate(
        self,
        previous: Observation,
        current: Observation,
        action: np.ndarray,
    ) -> Outcome:
        goal_line = self.half_length + self.ball_radius

        def predicate(kind, params):
            x, y, z = current.ball_pos
            if kind == "goal":
                old_x, old_y, old_z = previous.ball_pos
                if not old_x <= goal_line < x:
                    return False
                crossing = (goal_line - old_x) / (x - old_x)
                y = old_y + crossing * (y - old_y)
                z = old_z + crossing * (z - old_z)
                return (abs(y) + self.ball_radius <= self.goal_half_width
                        and z + self.ball_radius <= self.goal_height)
            if kind == "out_of_bounds":
                root_x, root_y, _ = current.root_pos
                return (abs(x) > goal_line or abs(y) > self.half_width + self.ball_radius
                        or abs(root_x) > self.half_length or abs(root_y) > self.half_width)
            if kind == "fall":
                return fallen(current, self.standing_height, params["height_ratio"], params["min_up_z"])
            raise ValueError(f"unsupported dribble termination {kind!r}")

        def feature(kind, params):
            if kind == "ball_approach":
                # The robot still needs room for its feet when near the ball.
                old_gap = np.linalg.norm(previous.ball_pos[:2] - previous.root_pos[:2])
                new_gap = np.linalg.norm(current.ball_pos[:2] - current.root_pos[:2])
                minimum = params["min_distance"]
                return float(max(minimum, old_gap) - max(minimum, new_gap))
            if kind == "ball_progress":
                return self._ball_to_goal(previous) - self._ball_to_goal(current)
            if kind == "time_cost":
                return 1.0
            if kind == "action_effort":
                return float(np.mean(action**2))
            if kind == "upright":
                return upright(current)
            raise ValueError(f"unsupported dribble reward {kind!r}")

        return Outcome(*score_transition(self._rules, predicate, feature))


class VectorArenaEnv:
    """Same-step autoreset: `obs` holds the new start and `info` the final state."""

    def __init__(
        self,
        arena: Arena,
        task: Task,
        num_envs: int,
        workers: int,
        seed: int | None,
        horizon: int,
    ) -> None:
        if horizon < 1:
            raise ValueError("horizon must be positive")
        if num_envs < 1:
            raise ValueError("num_envs must be positive")
        self.arena = arena
        self.task = task
        self.num_envs = num_envs
        self.horizon = horizon
        self.action_dim = arena.action_size
        self.substeps = arena.substeps
        self.dt = arena.dt
        self._steps = np.zeros(num_envs, dtype=np.int64)
        self._returns = np.zeros(num_envs)
        self._reseed(seed)
        self.pool = Pool(arena.model, num_envs, workers)
        try:
            self._states = [
                self.task.reset(self.arena, data, rng)
                for data, rng in zip(self.pool.data, self._rngs, strict=True)
            ]
            self.obs_dim = int(self.task.observe(self._states[0]).size)
        except BaseException:
            self.pool.close()
            raise

    def _reseed(self, seed: int | None) -> None:
        self._rngs = [
            np.random.default_rng(child)
            for child in np.random.SeedSequence(seed).spawn(self.num_envs)
        ]

    def _reset_one(self, index: int) -> Observation:
        self._steps[index] = 0
        self._returns[index] = 0.0
        state = self.task.reset(self.arena, self.pool.data[index], self._rngs[index])
        self._states[index] = state
        return state

    def reset(self, *, seed: int | None = None) -> np.ndarray:
        if seed is not None:
            self._reseed(seed)
        return np.stack([self.task.observe(self._reset_one(i)) for i in range(self.num_envs)])

    def _advance(self, actions: np.ndarray) -> None:
        for action, data in zip(actions, self.pool.data, strict=True):
            self.arena.apply_action(action, data=data)
        self.pool.step(self.substeps)

    def step(
        self, actions: np.ndarray
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[dict]]:
        actions = np.asarray(actions, dtype=np.float32)
        if actions.shape != (self.num_envs, self.action_dim):
            raise ValueError(f"expected actions shaped ({self.num_envs}, {self.action_dim})")
        if not np.isfinite(actions).all():
            raise ValueError("actions must be finite")
        actions = np.clip(actions, -1.0, 1.0)
        self._advance(actions)

        observations = []
        rewards = np.empty(self.num_envs, dtype=np.float32)
        terminated = np.zeros(self.num_envs, dtype=bool)
        truncated = np.zeros(self.num_envs, dtype=bool)
        infos = []
        for i, data in enumerate(self.pool.data):
            current = self.arena.observe(data=data)
            outcome = self.task.evaluate(self._states[i], current, actions[i])
            self._steps[i] += 1
            self._returns[i] += outcome.reward
            rewards[i] = outcome.reward
            terminated[i] = outcome.reason != "running"
            truncated[i] = not terminated[i] and self._steps[i] >= self.horizon
            info = {"reason": outcome.reason, "is_success": outcome.is_success}
            if terminated[i] or truncated[i]:
                if truncated[i]:
                    info["reason"] = "timeout"
                info["episode"] = {"r": float(self._returns[i]), "l": int(self._steps[i])}
                info["terminal_observation"] = self.task.observe(current)
                current = self._reset_one(i)
            else:
                self._states[i] = current
            observations.append(self.task.observe(current))
            infos.append(info)
        return np.stack(observations), rewards, terminated, truncated, infos

    def close(self) -> None:
        self.pool.close()


class DribbleEnv(VectorArenaEnv):
    task_id = "t2/dribble"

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
        action = {"action_scale": spec.action.params["scale"]} if spec is not None else {}
        arena = Arena(arena_root, robot=robot, substeps=substeps, **action)
        standing_height = float(arena.reset().root_pos[2])
        task = Dribble(arena.ball_radius, standing_height, spec=spec)
        super().__init__(arena, task, num_envs, workers, seed, horizon)
