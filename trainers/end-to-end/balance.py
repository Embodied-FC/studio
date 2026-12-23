"""Single-lane T2 balance task for the Lab PPO learner."""

from importlib import import_module

import mujoco
import numpy as np

from efc_lab.arena import _arena_modules
from efc_lab.contract import digest


TASK = "t2/sensor-balance"
SCHEMA_VERSION = 1
HORIZON = 50
SUBSTEPS = 10
ACTION_SCALE = 0.15  # radians around the fixed reset pose
IMU_CHANNELS = ("angular-velocity", "balance-acc")


def _encoder(kind, joint):
    return f"balance-{kind}-{joint}"


def _add_sensors(spec, robot):
    spec.add_sensor(
        name=IMU_CHANNELS[1], type=mujoco.mjtSensor.mjSENS_ACCELEROMETER,
        objtype=mujoco.mjtObj.mjOBJ_SITE, objname="imu",
    )
    for name in robot.asset.profile.actuator_names:
        for kind, sensor_type in (("q", mujoco.mjtSensor.mjSENS_JOINTPOS),
                                  ("dq", mujoco.mjtSensor.mjSENS_JOINTVEL)):
            spec.add_sensor(
                name=_encoder(kind, name), type=sensor_type,
                objtype=mujoco.mjtObj.mjOBJ_JOINT, objname=name,
            )


class SensorInput:
    """Read named MuJoCo sensor channels, never the free-root or world state."""

    def __init__(self, model, joint_names, neutral):
        groups = [
            IMU_CHANNELS,
            tuple(_encoder("q", name) for name in joint_names),
            tuple(_encoder("dq", name) for name in joint_names),
        ]
        self.names = tuple(name for group in groups for name in group)
        ids = [int(model.sensor(name).id) for name in self.names]
        self.indices = np.concatenate(
            [np.arange(model.sensor_adr[i], model.sensor_adr[i] + model.sensor_dim[i]) for i in ids]
        )
        self.offset = np.r_[np.zeros(6), neutral, np.zeros(len(joint_names))]
        self.scale = np.repeat([5., 9.81, 1., 10.], [3, 3, len(joint_names), len(joint_names)])
        self.size = self.offset.size
        if self.indices.size != self.size:
            raise ValueError("Arena model does not match the IMU and encoder layout")

    def read(self, sensordata):
        """Convert just the sampled channels to the policy layout."""
        observation = ((sensordata[self.indices] - self.offset) / self.scale).astype(np.float32)
        if not np.isfinite(observation).all():
            raise ValueError("Non-finite T2 sensor sample")
        return observation


class BalanceEnv:
    """One auto-resetting lane using Arena's serial T2 plant and joint-target command."""

    num_envs = 1

    def __init__(self, arena_root, seed):
        self.arena_root, scene_module, asset = _arena_modules(arena_root, "t2")
        self.scene = scene_module.MujocoScene(
            timestep=asset.profile.physics_timestep, configure_robot_spec=_add_sensors,
        )
        self.scene.add_robot(asset, robot_id="learner")
        self.scene.build()
        self.model, self.data = self.scene.model, self.scene.data
        self.plant = self.scene.plant("learner")
        self.profile = asset.profile
        self.model_path = asset.model_path
        self.joint_target = import_module("robocup_core.contracts").JointTarget
        self.neutral = np.array(asset.profile.default_joint_positions)
        self.action_dim = len(self.neutral)
        self.joint_names = tuple(asset.profile.actuator_names)
        joints = np.asarray(self.plant.binding.joint_ids)
        limited = self.model.jnt_limited[joints]
        ranges = self.model.jnt_range[joints]
        self.low = np.where(limited, ranges[:, 0], -np.inf)
        self.high = np.where(limited, ranges[:, 1], np.inf)
        self.sensors = SensorInput(self.model, self.joint_names, self.neutral)
        self.obs_dim = self.sensors.size
        self.dt = float(self.model.opt.timestep) * SUBSTEPS
        self.standing_height = asset.profile.reset_base_height
        self.root = self.plant.binding.root_qpos_address
        self.root_velocity = self.plant.binding.root_qvel_address
        self.rng = np.random.default_rng(seed)

    def contract(self):
        return {
            "task": TASK, "schema_version": SCHEMA_VERSION,
            "policy_input": ["local_gyro_rad_s/5", "local_accelerometer_m_s2/9.81",
                             "joint_position_rad_minus_reset_pose", "joint_velocity_rad_s/10"],
            "observation_dim": self.obs_dim,
            "joint_order": list(self.joint_names),
            "neutral_rad": self.neutral.tolist(),
            "action_scale_rad": ACTION_SCALE,
            "mjcf_sha256": digest(self.model_path),
            "pd_kp": list(self.profile.kp), "pd_kd": list(self.profile.kd),
            "control_interval_s": self.dt, "horizon_steps": HORIZON,
        }

    def _observe(self):
        # mj_step integrates qpos/qvel after computing sensors. Arena forwards
        # a scratch copy so the sample and score refer to the same instant.
        return self.sensors.read(self.scene.forwarded_sensor_data().sensordata)

    def reset(self):
        self.steps = 0
        mujoco.mj_resetData(self.model, self.data)
        self.plant.reset()
        # Simulator-only randomized starts; these values are not policy inputs.
        roll, pitch = self.rng.uniform(-0.075, 0.075, size=2)
        sin_r, sin_p = np.sin([roll / 2, pitch / 2])
        cos_r, cos_p = np.cos([roll / 2, pitch / 2])
        self.data.qpos[self.root + 3:self.root + 7] = (
            cos_r * cos_p, sin_r * cos_p, cos_r * sin_p, -sin_r * sin_p,
        )
        self.data.qvel[self.root_velocity:self.root_velocity + 2] = self.rng.uniform(-0.18, 0.18, 2)
        return self._observe()[None, :]

    def step(self, actions):
        actions = np.asarray(actions, dtype=np.float64)
        if actions.shape != (1, self.action_dim) or not np.isfinite(actions).all():
            raise ValueError(f"Expected actions with shape (1, {self.action_dim}) and finite values")
        action = actions[0].clip(-1.0, 1.0)
        target = np.clip(self.neutral + ACTION_SCALE * action, self.low, self.high)
        self.plant.apply_command(self.joint_target(q_des=target))
        self.plant.step(SUBSTEPS)
        self.steps += 1
        observation = self._observe()

        # Reward and termination can use privileges; the actor (and critic)
        # receive only the SensorInput above, including on terminal frames.
        height, _, qx, qy, _ = self.data.qpos[self.root + 2:self.root + 7]
        upright = 1.0 - 2.0 * (qx**2 + qy**2)
        speed = np.linalg.norm(self.data.qvel[self.root_velocity:self.root_velocity + 2])
        fall = bool(height < 0.70 * self.standing_height or upright < 0.75)
        success = not fall and self.steps >= HORIZON
        reward = float(upright - 0.20 * min(speed**2, 1.0) - 0.05 * np.mean(action**2) - fall)
        info = {"reason": "fall" if fall else "time_limit" if success else "running",
                "is_success": success}
        if fall or success:
            info["terminal_observation"] = observation
            next_observation = self.reset()
        else:
            next_observation = observation[None, :]
        return (next_observation, np.array([reward], dtype=np.float32),
                np.array([fall]), np.array([success]), [info])
