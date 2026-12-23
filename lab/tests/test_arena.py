import math

import mujoco
import numpy as np
import pytest

from efc_lab.arena import Arena, _arena_modules, scene_observation


@pytest.fixture(scope="module")
def arena():
    return Arena()


def test_arena_loads_t2_and_physical_match_ball(arena):
    geometry = arena.model.geom("ball_geom")
    assert arena.model_path.is_relative_to(arena.arena_root)
    assert arena.model.nmesh > 25
    assert arena.model.nu == arena.action_size == len(arena.action_names) == 31
    assert arena.model.body(arena.robot_root_body_id).name == "trunk"
    assert geometry.type[0] == mujoco.mjtGeom.mjGEOM_SPHERE
    assert geometry.size[0] == pytest.approx(0.11)
    assert arena.model.body(arena.ball_body_id).mass[0] == pytest.approx(0.41)
    assert arena.model.opt.timestep == pytest.approx(0.002)
    assert arena.dt == pytest.approx(0.02)


def test_external_reset_control_and_observe_match_scalar_step(arena):
    separate = mujoco.MjData(arena.model)
    spawn = {
        "robot_xy": (0.1, -0.2), "robot_yaw": math.pi / 2,
        "ball_xy": (0.7, 0.3), "ball_velocity": (0.8, -0.1, 0.0),
    }
    initial = arena.reset(**spawn)
    external = arena.reset(**spawn, data=separate)
    np.testing.assert_allclose(external.root_pos, [0.1, -0.2, 0.979])
    np.testing.assert_allclose(external.root_quat, [math.sqrt(0.5), 0, 0, math.sqrt(0.5)])
    np.testing.assert_array_equal(external.ball_vel, [0.8, -0.1, 0])
    actions = np.random.default_rng(7).uniform(-0.2, 0.2, (5, arena.action_size))
    for i, action in enumerate(actions):
        arena.apply_action(action, data=separate)
        assert separate.time == pytest.approx(i * arena.dt)
        assert np.linalg.norm(separate.ctrl) > 0.0
        mujoco.mj_step(arena.model, separate, nstep=arena.substeps)
        stepped = arena.step(action)
        manual = arena.observe(data=separate)
        assert stepped.time == pytest.approx((i + 1) * arena.dt)
        for field in ("root_pos", "root_quat", "root_linvel", "root_angvel", "joint_pos", "joint_vel", "ball_pos", "ball_vel"):
            np.testing.assert_array_equal(getattr(manual, field), getattr(stepped, field))
        assert manual.ball_contact == stepped.ball_contact
    assert 0.0 < stepped.ball_vel[0] < initial.ball_vel[0]
    np.testing.assert_array_equal(initial.ball_pos, [0.7, 0.3, 0.11])
    np.testing.assert_array_equal(external.ball_pos, initial.ball_pos)
    np.testing.assert_array_equal(external.joint_pos, initial.joint_pos)
    assert arena.reset(**spawn, data=separate).time == 0.0
    assert arena.data.time == pytest.approx(len(actions) * arena.dt)


def test_observe_reports_current_robot_contact_and_world_angular_velocity(arena):
    far = arena.reset(ball_xy=(0.55, 0.0))
    assert far.ball_contact is False
    near = arena.reset(ball_xy=(0.15, 0.1))
    assert near.ball_contact is True
    # Emulate a completed state update without refreshing the cached contacts.
    ball_joint = arena.model.joint("ball_free")
    arena.data.qpos[int(ball_joint.qposadr[0])] = 0.9
    assert arena.observe().ball_contact is False
    assert near.ball_contact is True

    arena.reset(robot_yaw=math.pi / 2)
    root_joint = arena.model.joint("world_joint")
    angular = int(root_joint.dofadr[0]) + 3
    arena.data.qvel[angular : angular + 3] = [2.0, 0.0, 0.0]
    np.testing.assert_allclose(arena.observe().root_angvel, [0.0, 2.0, 0.0], atol=1e-12)


def test_neutral_action_keeps_t2_upright_for_initial_second(arena):
    state = arena.reset()
    for _ in range(50):
        state = arena.step(np.zeros(arena.action_size))
    assert state.time == pytest.approx(1.0)
    assert state.root_pos[2] > 0.9
    assert 1 - 2 * np.dot(state.root_quat[1:3], state.root_quat[1:3]) > 0.98
    np.testing.assert_allclose(state.ball_pos, [0.55, 0.0, arena.ball_radius], atol=1e-3)


def test_existing_arena_scene_observation_binds_each_seat(arena):
    from robocup_core.backends.mujoco.scene import MujocoScene
    from robocup_core.contracts import WorldPose

    scene = MujocoScene(timestep=arena.model.opt.timestep)
    _, _, asset = _arena_modules(arena.arena_root, "t2")
    scene.add_robot(asset, robot_id="blue", pose=WorldPose(-0.3, -0.1, 0.0))
    scene.add_robot(asset, robot_id="red", pose=WorldPose(1.1, 0.2, math.pi))
    scene.add_ball(position=(0.4, 0.1, arena.ball_radius))
    scene.build()
    scene.place_ball((0.4, 0.1, arena.ball_radius), velocity=(0.2, 0, 0))
    blue = scene_observation(scene, "blue")
    red = scene_observation(scene, "red", ball_contact=True)
    np.testing.assert_allclose(blue.root_pos, [-0.3, -0.1, 0.979])
    np.testing.assert_allclose(red.root_pos, [1.1, 0.2, 0.979])
    np.testing.assert_allclose(red.root_quat, [0, 0, 0, 1], atol=1e-12)
    np.testing.assert_array_equal(red.ball_pos, blue.ball_pos)
    np.testing.assert_array_equal(red.ball_vel, [0.2, 0, 0])
    assert red.ball_contact and not blue.ball_contact
