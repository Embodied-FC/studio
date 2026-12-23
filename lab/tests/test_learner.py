import numpy as np
import torch
from stable_baselines3 import PPO

from efc_lab.learner import VectorAdapter, evaluate, export, train


class _ToyTask:
    """Lanes complete on different steps, with distinct end causes and rewards."""

    obs_dim = 3
    action_dim = 2

    def __init__(self, num_envs=2):
        self.num_envs = num_envs
        self.lane = np.arange(num_envs)
        self.clock = np.zeros(num_envs, dtype=np.int64)
        self.resets = 0

    def _obs(self):
        return np.column_stack((self.lane, self.clock, self.clock**2)).astype(np.float32)

    def reset(self):
        self.clock.fill(0)
        self.resets += 1
        return self._obs()

    def step(self, actions):
        assert actions.shape == (self.num_envs, self.action_dim)
        assert np.isfinite(actions).all() and np.abs(actions).max() <= 1
        self.clock += 1
        done = self.clock >= self.lane + 1
        truncated = done & (self.lane % 2 == 0)
        terminated = done & ~truncated
        before_reset = self._obs()
        infos = [
            {"terminal_observation": before_reset[i], "is_success": bool(terminated[i])}
            if done[i]
            else {}
            for i in self.lane
        ]
        self.clock[done] = 0
        rewards = (1 + self.lane).astype(np.float32)
        return self._obs(), rewards, terminated, truncated, infos


def test_vector_adapter_preserves_timeout_terminal_state():
    vec = VectorAdapter(_ToyTask())
    vec.reset()
    obs, _, done, infos = vec.step(np.zeros((2, 2), dtype=np.float32))
    assert done.tolist() == [True, False]
    assert infos[0]["TimeLimit.truncated"] is True
    np.testing.assert_array_equal(obs[0], [0, 0, 0])
    np.testing.assert_array_equal(infos[0]["terminal_observation"], [0, 1, 1])
    _, _, done, infos = vec.step(np.zeros((2, 2), dtype=np.float32))
    assert done.tolist() == [True, True]
    assert infos[1]["TimeLimit.truncated"] is False


def test_checkpoint_resume_evaluate_export(tmp_path):
    source = _ToyTask()
    checkpoint = train(source, "auto", 8, tmp_path / "initial", seed=42)
    assert PPO.load(checkpoint, device="cpu").num_timesteps == 8

    # Changing the number of lanes is valid; steps are cumulative transitions.
    resumed = train(_ToyTask(3), "cpu", 6, tmp_path / "resumed", seed=42, resume=checkpoint)
    model = PPO.load(resumed, device="cpu")
    assert model.num_timesteps == 14
    assert PPO.load(checkpoint, device="cpu").num_timesteps == 8

    independent = _ToyTask()
    metrics = evaluate(independent, resumed, episodes=3)
    assert independent.resets == 1
    assert metrics == {
        "episodes": 3,
        "fall_rate": 0.0,
        "mean_reward": 2.0,
        "std_reward": np.sqrt(2),
        "mean_episode_length": 4 / 3,
        "success_rate": 1 / 3,
    }

    exported = export(resumed, tmp_path / "policy.pt2")
    policy = torch.export.load(exported).module()
    for batch in (1, 7):
        obs = torch.randn(batch, source.obs_dim, generator=torch.Generator().manual_seed(3))
        expected, _ = model.predict(obs.numpy(), deterministic=True)
        torch.testing.assert_close(policy(obs), torch.from_numpy(expected), rtol=1e-5, atol=1e-6)
