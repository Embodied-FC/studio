from dataclasses import replace

import mujoco
import numpy as np
import pytest

from efc_lab.arena import Arena
from efc_lab.walk import (
    WALK_ACTION_DIM,
    WALK_COMMAND,
    WALK_OBS_DIM,
    WALK_PERIOD,
    WalkController,
    WalkEnv,
    walk_observation,
)


def test_policy_input_is_body_frame_and_does_not_use_ball_state():
    arena = Arena()
    state = arena.reset(robot_yaw=np.pi / 2)
    state = replace(state, root_linvel=np.array([0., 2., 0.]), root_angvel=np.array([0., 5., 0.]))
    obs = walk_observation(state, standing_height=state.root_pos[2])
    assert obs.shape == (WALK_OBS_DIM,)
    assert obs.dtype == np.float32
    np.testing.assert_allclose(obs[:10], [1, 0, 0, -1, 1, 0, 0, 1, 0, 0], atol=1e-6)
    np.testing.assert_allclose(obs[-5:], [*WALK_COMMAND, 1, 0], atol=1e-6)
    other_ball = replace(
        state, ball_pos=np.array([10., 5., 0.1]), ball_vel=np.ones(3), ball_contact=True
    )
    np.testing.assert_array_equal(obs, walk_observation(other_ball, standing_height=state.root_pos[2]))


def test_zero_residual_walks_to_finish_and_autoresets():
    env = WalkEnv(num_envs=2, workers=2)
    try:
        initial = env.reset(seed=11)
        assert env.action_dim == WALK_ACTION_DIM
        assert env.obs_dim == WALK_OBS_DIM
        assert env.dt == pytest.approx(WALK_PERIOD)
        actions = np.zeros((2, env.action_dim))
        finished = set()
        for _ in range(160):
            obs, reward, terminated, truncated, infos = env.step(actions)
            assert np.isfinite(obs).all()
            assert np.isfinite(reward).all()
            assert not truncated.any()
            for lane in np.flatnonzero(terminated):
                info = infos[lane]
                assert info["reason"] == "finish"
                assert info["is_success"]
                assert info["episode"]["l"] > 100
                assert info["terminal_observation"].shape == (WALK_OBS_DIM,)
                assert env.pool.data[lane].time == 0.0
                assert env.arena.observe(data=env.pool.data[lane]).root_pos[0] == 0.0
                finished.add(lane)
            if len(finished) == env.num_envs:
                break
        assert len(finished) == env.num_envs
        np.testing.assert_array_equal(initial, env.reset(seed=11))
        first = env.step(actions)[0]
        # Starting over wipes each controller's temporal history as well.
        for _ in range(20):
            env.step(actions)
        env.reset(seed=11)
        np.testing.assert_array_equal(first, env.step(actions)[0])
    finally:
        env.close()


def test_zero_residual_matches_arena_walk_policy_targets():
    arena = Arena()
    controller = WalkController(arena)

    # Arena and Lab share the same synchronized frames; their WALK outputs
    # should agree through both the startup ramp and normal locomotion.
    from robocup_core.contracts.rotation import quat_wxyz_to_matrix, yaw_from_quat
    t2 = arena.arena_root / "robots/t2"
    if (t2 / "motion_bridge.py").is_file():
        from t2_motion import motion_asset
        from t2_motion.motion import MotionCommand, MotionMode
        from t2_motion.policies.t2_policy import T2PolicyRuntime

        asset = motion_asset()
        arena_policy = T2PolicyRuntime(asset.profile, asset.policy_dir, "cpu")
    else:
        from robocup_core.robot.motion import MotionCommand, MotionMode
        from robots.t2.policies.t2_policy import T2PolicyRuntime
        from robots.t2.profile import T2_PROFILE

        arena_policy = T2PolicyRuntime(T2_PROFILE, t2 / "weights", "cpu")
    state = arena.reset(robot_yaw=0.14, ball_xy=(0, 3))
    command = MotionCommand(mode=MotionMode.WALK, vx=WALK_COMMAND[0])
    for _ in range(30):
        inverse = quat_wxyz_to_matrix(state.root_quat).T
        expected = arena_policy.step(
            MotionMode.WALK, command, state.joint_pos, state.joint_vel,
            inverse @ state.root_angvel, -inverse[:, 2], yaw_from_quat(state.root_quat),
            np.zeros(2), np.zeros(2), False,
        )
        observed = controller.target(state, np.zeros(WALK_ACTION_DIM))
        np.testing.assert_allclose(observed, expected, atol=1e-6)
        for _ in range(arena.substeps):
            arena.apply_joint_target(observed)
            mujoco.mj_step(arena.model, arena.data)
        state = arena.observe()
