"""PPO training, checkpoint evaluation, and CPU policy export."""

import json
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from typing import Any, Mapping, TextIO

import numpy as np
import torch
from gymnasium.spaces import Box
from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.utils import check_for_correct_spaces
from stable_baselines3.common.vec_env import VecEnv
from torch import nn


class VectorAdapter(VecEnv):
    """Adapt an already vectorized, automatically resetting task to SB3."""

    def __init__(self, env: Any) -> None:
        self.task = env
        self._actions: np.ndarray | None = None
        observation_space = Box(-np.inf, np.inf, (env.obs_dim,), dtype=np.float32)
        action_space = Box(-1.0, 1.0, (env.action_dim,), dtype=np.float32)
        super().__init__(env.num_envs, observation_space, action_space)

    def reset(self) -> np.ndarray:
        self._actions = None
        obs = self.task.reset()
        self.reset_infos = [{} for _ in range(self.num_envs)]
        self._reset_seeds()
        self._reset_options()
        return obs

    def step_async(self, actions: np.ndarray) -> None:
        if self._actions is not None:
            raise RuntimeError("step_async called before collecting the pending step")
        self._actions = actions

    def step_wait(self) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[dict]]:
        if self._actions is None:
            raise RuntimeError("step_wait called without pending actions")
        actions, self._actions = self._actions, None
        obs, rewards, terminated, truncated, infos = self.task.step(actions)
        done = np.logical_or(terminated, truncated)
        out_infos = [dict(info) for info in infos]
        for i, info in enumerate(out_infos):
            # PPO bootstraps timeouts from the state just before auto-reset.
            info["TimeLimit.truncated"] = bool(truncated[i] and not terminated[i])
            if done[i] and "terminal_observation" not in info:
                raise ValueError(f"Done environment {i} omitted terminal_observation")
        return obs, rewards, done, out_infos

    def close(self) -> None:
        if hasattr(self.task, "close"):
            self.task.close()

    def get_attr(self, attr_name: str, indices=None) -> list[Any]:
        if attr_name == "render_mode":
            return [None for _ in self._get_indices(indices)]
        return [getattr(self.task, attr_name) for _ in self._get_indices(indices)]

    def set_attr(self, attr_name: str, value: Any, indices=None) -> None:
        if set(self._get_indices(indices)) != set(range(self.num_envs)):
            raise NotImplementedError("Task attributes are shared by all vector lanes")
        setattr(self.task, attr_name, value)

    def env_method(self, method_name: str, *args, indices=None, **kwargs) -> list[Any]:
        if set(self._get_indices(indices)) != set(range(self.num_envs)):
            raise NotImplementedError("Task methods operate on all vector lanes")
        result = getattr(self.task, method_name)(*args, **kwargs)
        return [result for _ in range(self.num_envs)]

    def env_is_wrapped(self, wrapper_class, indices=None) -> list[bool]:
        return [False for _ in self._get_indices(indices)]


def _training_device(device: str) -> str:
    # Running this small policy on CPU avoids transferring each MuJoCo step.
    if device == "auto":
        return "cpu"
    kind = torch.device(device).type
    if kind == "cuda" and not torch.cuda.is_available():
        raise ValueError(f"Training device {device!r} was requested but CUDA is unavailable")
    if kind == "mps" and not torch.backends.mps.is_available():
        raise ValueError(f"Training device {device!r} was requested but MPS is unavailable")
    return device


class _TrainingMetrics(BaseCallback):
    """Write training observations without adding environment steps."""

    _progress_interval = 2.0
    _episode_window = 100

    def __init__(self, stream: TextIO, requested_steps: int) -> None:
        super().__init__()
        self.stream = stream
        self.requested_steps = requested_steps
        self.recent: deque[tuple[float, int, bool | None, bool | None]] = deque(
            maxlen=self._episode_window
        )

    def _on_training_start(self) -> None:
        lanes = self.training_env.num_envs
        self.returns = np.zeros(lanes, dtype=np.float64)
        self.lengths = np.zeros(lanes, dtype=np.int64)
        self.episodes = 0
        self.started_at = self.last_at = monotonic()
        self.start_steps = self.last_steps = int(self.model.num_timesteps)
        self._record("start", self.started_at)

    def _on_step(self) -> bool:
        # SB3 invokes this after the actual step, before adding timeout
        # bootstrapping to the rewards kept in the rollout buffer.
        self.returns += self.locals["rewards"]
        self.lengths += 1
        infos = self.locals["infos"]
        for lane in np.flatnonzero(self.locals["dones"]):
            info = infos[lane]
            reason = info.get("reason")
            success = info.get("is_success")
            self.recent.append(
                (
                    float(self.returns[lane]),
                    int(self.lengths[lane]),
                    reason == "fall" if reason is not None else None,
                    bool(success) if success is not None else None,
                )
            )
            self.episodes += 1
            self.returns[lane] = 0
            self.lengths[lane] = 0
        now = monotonic()
        if now - self.last_at >= self._progress_interval:
            self._record("progress", now)
        return True

    def _on_rollout_end(self) -> None:
        self._record("rollout", monotonic())

    def finish(self) -> None:
        self._record("end", monotonic())

    @staticmethod
    def _rate(values: tuple[bool | None, ...]) -> float | None:
        if any(value is None for value in values):
            return None
        return sum(value is True for value in values) / len(values)

    def _record(self, event: str, now: float) -> None:
        steps = int(self.model.num_timesteps)
        interval = now - self.last_at
        advanced = steps - self.last_steps
        record = {
            "schema_version": 1,
            "event": event,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "steps": steps,
            "start_steps": self.start_steps,
            "target_steps": self.start_steps + self.requested_steps,
            "elapsed_seconds": now - self.started_at,
            "steps_per_second": advanced / interval if advanced > 0 and interval > 0 else None,
            "episodes": self.episodes,
            "episode_window": len(self.recent),
            "mean_reward": None,
            "mean_episode_length": None,
            "fall_rate": None,
            "success_rate": None,
        }
        if self.recent:
            returns, lengths, falls, successes = zip(*self.recent)
            mean_reward = sum(returns) / len(returns)
            record.update(
                mean_reward=mean_reward if np.isfinite(mean_reward) else None,
                mean_episode_length=sum(lengths) / len(lengths),
                fall_rate=self._rate(falls),
                success_rate=self._rate(successes),
            )
        self.stream.write(json.dumps(record, allow_nan=False, separators=(",", ":")) + "\n")
        self.stream.flush()
        self.last_at, self.last_steps = now, steps


def effective_ppo_options(
    num_envs: int, steps: int, options: Mapping[str, int | float] | None = None,
) -> dict[str, int | float]:
    """Adapt the configured PPO caps to the rollout; prefer full batches."""
    if steps <= 0 or num_envs <= 0:
        raise ValueError("steps and num_envs must be positive")
    result = dict(learning_rate=0.0003, gamma=0.99, gae_lambda=0.95, ent_coef=0.0,
                  clip_range=0.2, n_steps=256, batch_size=64)
    if options is not None:
        result.update(options)
    n_steps = min(int(result["n_steps"]), max(2, (steps + num_envs - 1) // num_envs))
    buffer_size = n_steps * num_envs
    batch_size = next(
        (size for size in range(min(int(result["batch_size"]), buffer_size), 1, -1)
         if buffer_size % size == 0),
        # A prime-sized buffer may have no smaller full batch. Preserve the
        # original full-batch fallback for the standard minibatch setting.
        buffer_size if result["batch_size"] == 64 else min(int(result["batch_size"]), buffer_size),
    )
    result.update(n_steps=n_steps, batch_size=batch_size)
    return result


def train(
    env: Any,
    device: str,
    steps: int,
    output: Path,
    seed: int,
    resume: Path | None = None,
    *,
    ppo_options: Mapping[str, int | float] | None = None,
) -> Path:
    """Train for at least ``steps`` additional transitions and save ``ppo.zip``."""
    vec = VectorAdapter(env)
    device = _training_device(device)
    settings = effective_ppo_options(vec.num_envs, steps, ppo_options)
    if resume is None:
        model = PPO("MlpPolicy", vec, device=device, seed=seed, **settings)
    else:
        model = PPO.load(resume, env=vec, device=device, seed=seed, **settings)
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    checkpoint = output / "ppo.zip"
    metrics_path = output / "metrics.jsonl"
    # Keep historical invocations, including when resuming in the same folder.
    # Separate an interrupted final line from the next invocation's start.
    with metrics_path.open("a+b") as existing:
        if existing.tell() > 0:
            existing.seek(-1, 2)
            if existing.read(1) != b"\n":
                existing.seek(0)
                tail_start = 0
                for line in existing:
                    if line.endswith(b"\n"):
                        tail_start = existing.tell()
                try:
                    json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    existing.truncate(tail_start)
                else:
                    existing.write(b"\n")
    with metrics_path.open("a", encoding="utf-8") as stream:
        metrics = _TrainingMetrics(stream, steps)
        model.learn(total_timesteps=steps, reset_num_timesteps=resume is None, callback=metrics)
        with TemporaryDirectory(dir=output) as tmp:
            staged = Path(tmp) / checkpoint.name
            model.save(staged)
            staged.replace(checkpoint)
        metrics.finish()
    return checkpoint


def evaluate(env: Any, checkpoint: Path | None, episodes: int) -> dict[str, int | float]:
    """Evaluate deterministic actions on fresh episodes with fixed quotas per lane."""
    if episodes <= 0:
        raise ValueError("episodes must be positive")
    vec = VectorAdapter(env)
    model = PPO.load(checkpoint, device="cpu") if checkpoint else None
    if model is not None:
        check_for_correct_spaces(vec, model.observation_space, model.action_space)
    falls = 0
    quota = np.full(vec.num_envs, episodes // vec.num_envs)
    quota[: episodes % vec.num_envs] += 1
    counts = np.zeros_like(quota)
    returns = np.zeros(vec.num_envs, dtype=np.float64)
    lengths = np.zeros_like(quota)
    episode_returns: list[float] = []
    episode_lengths: list[int] = []
    successes: list[bool] = []
    obs = vec.reset()
    while np.any(counts < quota):
        if model is None:
            actions = np.zeros((env.num_envs, env.action_dim), dtype=np.float32)
        else:
            actions, _ = model.predict(obs, deterministic=True)
        obs, rewards, done, infos = vec.step(actions)
        returns += rewards
        lengths += 1
        for i in np.flatnonzero(done):
            if counts[i] < quota[i]:
                counts[i] += 1
                falls += int(infos[i].get("reason") == "fall")
                episode_returns.append(float(returns[i]))
                episode_lengths.append(int(lengths[i]))
                if "is_success" in infos[i]:
                    successes.append(bool(infos[i]["is_success"]))
            returns[i] = 0
            lengths[i] = 0
    result = {
        "episodes": episodes,
        "fall_rate": falls / episodes,
        "mean_reward": float(np.mean(episode_returns)),
        "std_reward": float(np.std(episode_returns)),
        "mean_episode_length": float(np.mean(episode_lengths)),
    }
    if len(successes) == episodes:
        result["success_rate"] = float(np.mean(successes))
    return result


class _PolicyExport(nn.Module):
    """The deterministic actor of the lab's PPO MlpPolicy."""

    def __init__(self, model: PPO) -> None:
        super().__init__()
        policy = model.policy
        if policy.squash_output:
            raise ValueError("Export expects the lab's unsquashed PPO policy")
        self.features = policy.pi_features_extractor
        self.actor = policy.mlp_extractor.policy_net
        self.actions = policy.action_net
        self.register_buffer("low", torch.from_numpy(model.action_space.low))
        self.register_buffer("high", torch.from_numpy(model.action_space.high))

    def forward(self, observation: torch.Tensor) -> torch.Tensor:
        action = self.actions(self.actor(self.features(observation)))
        return action.clamp(min=self.low, max=self.high)


def export(checkpoint: Path, path: Path) -> Path:
    """Write a verified PyTorch export: float32 [N, obs_dim] -> [N, action_dim]."""
    model = PPO.load(checkpoint, device="cpu")
    actor = _PolicyExport(model).eval()
    obs_dim = model.observation_space.shape[0]
    rng = torch.Generator().manual_seed(42)
    example = torch.randn(4, obs_dim, generator=rng, dtype=torch.float32)
    validation = [
        torch.zeros(1, obs_dim, dtype=torch.float32),
        torch.randn(7, obs_dim, generator=rng, dtype=torch.float32),
    ]
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad(), TemporaryDirectory(dir=path.parent) as tmp:
        program = torch.export.export(
            actor, (example,), dynamic_shapes=({0: torch.export.Dim("batch", min=1)},)
        )
        staged = Path(tmp) / "policy.pt2"
        torch.export.save(program, staged)
        loaded = torch.export.load(staged).module()
        for obs in validation:
            expected, _ = model.predict(obs.numpy(), deterministic=True)
            torch.testing.assert_close(loaded(obs), torch.from_numpy(expected), rtol=1e-5, atol=1e-6)
        staged.replace(path)
    return path
