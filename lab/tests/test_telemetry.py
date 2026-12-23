import json

import numpy as np

from efc_lab import learner


class _Task:
    num_envs = 2
    obs_dim = 1
    action_dim = 1

    def __init__(self, on_step=None):
        self.age = np.zeros(self.num_envs, dtype=int)
        self.calls = 0
        self.on_step = on_step

    def reset(self):
        self.age.fill(0)
        return self._obs()

    def _obs(self):
        return self.age.astype(np.float32)[:, None]

    def step(self, actions):
        self.calls += 1
        if self.on_step:
            self.on_step(self.calls)
        self.age += 1
        terminated = np.array([self.age[0] == 3, False])
        truncated = np.array([False, self.age[1] == 4])
        before_reset = self._obs()
        infos = [
            {"reason": "fall", "is_success": False, "terminal_observation": before_reset[0]}
            if terminated[0]
            else {},
            {"reason": "timeout", "terminal_observation": before_reset[1]} if truncated[1] else {},
        ]
        self.age[terminated | truncated] = 0
        return self._obs(), np.array([1, 2], dtype=np.float32), terminated, truncated, infos


def _read(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def test_training_metrics_follow_real_transitions_and_flush_live(tmp_path, monkeypatch):
    path = tmp_path / "metrics.jsonl"
    wall_time = 100.0

    def on_step(calls):
        nonlocal wall_time
        wall_time += 0.75
        # Read while the environment is still stepping, before the rollout ends.
        if calls == 1:
            start, = _read(path)
            assert start["event"] == "start"
            assert (start["steps"], start["target_steps"], start["episodes"]) == (0, 7, 0)
            for key in ("steps_per_second", "mean_reward", "fall_rate", "success_rate"):
                assert start[key] is None
        elif calls == 4:
            progress = _read(path)[-1]
            assert progress["event"] == "progress"
            assert (progress["steps"], progress["episodes"], progress["episode_window"]) == (6, 1, 1)
            assert progress["mean_reward"] == 3
            assert progress["fall_rate"] == 1
            assert progress["success_rate"] == 0
            assert progress["steps_per_second"] == 6 / 2.25

    monkeypatch.setattr(learner, "monotonic", lambda: wall_time)
    task = _Task(on_step)
    checkpoint = learner.train(task, "cpu", 7, tmp_path, seed=3)
    history = _read(path)
    assert [row["event"] for row in history] == ["start", "progress", "rollout", "end"]
    assert task.calls == 4
    for row in history[-2:]:
        assert (row["steps"], row["target_steps"], row["episodes"]) == (8, 7, 2)
        assert row["mean_reward"] == 5.5
        assert row["mean_episode_length"] == 3.5
        assert row["fall_rate"] == 0.5
        assert row["success_rate"] is None
    assert checkpoint.is_file()

    with path.open("ab") as stream:
        stream.write(b'{"event":"progr')
    resumed_task = _Task()
    learner.train(resumed_task, "cpu", 5, tmp_path, seed=3, resume=checkpoint)
    resumed = _read(path)
    assert resumed[: len(history)] == history
    start, rollout, end = resumed[len(history):]
    assert start["event"] == "start"
    assert (start["steps"], start["start_steps"], start["target_steps"]) == (8, 8, 13)
    assert start["episodes"] == 0
    assert resumed_task.calls == 3
    assert (rollout["event"], rollout["steps"], rollout["episodes"]) == ("rollout", 14, 1)
    assert (end["event"], end["steps"], end["episodes"]) == ("end", 14, 1)
