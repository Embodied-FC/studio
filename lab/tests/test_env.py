from dataclasses import replace

import numpy as np
import pytest

from efc_lab.env import DribbleEnv


@pytest.fixture
def env():
    result = DribbleEnv(num_envs=2, workers=2, seed=13, horizon=3)
    yield result
    result.close()


def test_seeded_reset_and_vector_steps(env):
    initial = env.reset(seed=31)
    assert initial.shape == (2, env.obs_dim)
    assert initial.dtype == np.float32
    assert not np.array_equal(initial[0], initial[1])
    np.testing.assert_array_equal(env.reset(seed=31), initial)
    assert not np.array_equal(env.reset(), initial)

    serial = DribbleEnv(num_envs=2, workers=1, seed=31, horizon=3)
    try:
        env.reset(seed=31)
        serial.reset(seed=31)
        rng = np.random.default_rng(10)
        for _ in range(7):
            actions = rng.uniform(-0.1, 0.1, (2, env.action_dim))
            actual = env.step(actions)
            expected = serial.step(actions)
            for value, target in zip(actual[:4], expected[:4], strict=True):
                np.testing.assert_array_equal(value, target)
            assert [info["reason"] for info in actual[4]] == [
                info["reason"] for info in expected[4]
            ]
            assert np.isfinite(actual[0]).all()
            assert np.isfinite(actual[1]).all()
    finally:
        serial.close()


def test_autoreset_only_resets_completed_slot_and_keeps_terminal_state(env):
    env.reset(seed=19)
    ref = DribbleEnv(num_envs=2, workers=2, seed=19, horizon=3)
    try:
        ref.reset(seed=19)
        # Only slot zero's ball should roll across the positive goal line.
        goal_line = env.task.half_length + env.task.ball_radius
        env.arena.reset(
            ball_xy=(goal_line - 0.004, 0),
            ball_velocity=(1.0, 0, 0),
            data=env.pool.data[0],
        )
        actions = np.zeros((2, env.action_dim))
        obs, reward, terminated, truncated, infos = env.step(actions)
        reference_obs, *_ = ref.step(actions)

        assert terminated.tolist() == [True, False]
        assert truncated.tolist() == [False, False]
        assert infos[0]["reason"] == "goal"
        assert infos[0]["is_success"]
        assert reward[0] > 0
        assert infos[0]["episode"]["l"] == 1
        assert not np.array_equal(obs[0], infos[0]["terminal_observation"])
        np.testing.assert_array_equal(obs[1], reference_obs[1])
        assert env.pool.data[0].time == 0
        assert env.pool.data[1].time == pytest.approx(env.dt)

        env.step(actions)
        ref.step(actions)
        obs, _, terminated, truncated, infos = env.step(actions)
        reference_obs, *_ = ref.step(actions)
        assert terminated.tolist() == [False, False]
        assert truncated.tolist() == [False, True]
        assert infos[1]["reason"] == "timeout"
        assert infos[1]["episode"]["l"] == 3
        assert infos[1]["terminal_observation"].shape == (env.obs_dim,)
        np.testing.assert_array_equal(obs[1], reference_obs[1])
    finally:
        ref.close()


def test_dribble_goal_must_cross_line_between_posts_and_under_bar(env):
    state = env.arena.observe(data=env.pool.data[0])
    task = env.task
    a = np.zeros(env.action_dim)
    line = task.half_length + task.ball_radius
    on_line = replace(state, ball_pos=np.array([line - 0.01, 0, task.ball_radius]))
    assert task.evaluate(state, on_line, a).reason == "running"
    for y, z in [(0.0, task.ball_radius), (0.6, task.ball_radius), (0.0, 1.01)]:
        before = replace(on_line, ball_pos=np.array([line - 0.01, y, z]))
        after = replace(before, ball_pos=np.array([line + 0.01, y, z]))
        result = task.evaluate(before, after, a)
        goal = y == 0 and z == task.ball_radius
        assert result.reason == ("goal" if goal else "out_of_bounds")
        assert result.is_success is goal
        assert task.evaluate(after, after, a).reason == "out_of_bounds"


def test_dribble_distinguishes_a_tilted_robot_from_ball_out(env):
    state = env.arena.observe(data=env.pool.data[0])
    a = np.zeros(env.action_dim)
    tilted = replace(state, root_quat=np.array([0.0, 1.0, 0.0, 0.0]))
    out = replace(state, ball_pos=np.array([0, 1.4, env.task.ball_radius]))
    assert env.task.evaluate(state, tilted, a).reason == "fall"
    assert env.task.evaluate(state, out, a).reason == "out_of_bounds"
