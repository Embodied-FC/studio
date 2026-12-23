import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import pytest


TRAINER = Path(__file__).resolve().parents[2] / "trainers" / "end-to-end"


@pytest.fixture(scope="module")
def sample():
    spec = importlib.util.spec_from_file_location("sensor_balance_example", TRAINER / "balance.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.BalanceEnv(None, seed=0)


def test_policy_reads_imu_and_encoders_and_excludes_truth(sample):
    sample.reset()
    joint = sample.model.joint("left_knee_pitch_joint")
    index = sample.joint_names.index("left_knee_pitch_joint")
    sample.data.qpos[joint.qposadr[0]] = 0.2
    sample.data.qvel[joint.dofadr[0]] = -2.0
    sample.data.qvel[sample.root_velocity + 3:sample.root_velocity + 6] = [1., 2., -3.]
    frame = sample.scene.forwarded_sensor_data()
    reading = sample.sensors.read(frame.sensordata)
    np.testing.assert_allclose(reading[:3], [0.2, 0.4, -0.6])
    np.testing.assert_allclose(reading[3:6], frame.sensor("balance-acc").data / 9.81)
    assert reading.shape == (68,)
    assert reading[6 + index] == pytest.approx(0.2)
    assert reading[37 + index] == pytest.approx(-0.2)
    # Even though the original Arena model exposes these, they cannot reach the actor.
    for name in ("position", "orientation", "linear-velocity"):
        frame.sensor(name).data[:] = 123.0
    np.testing.assert_array_equal(sample.sensors.read(frame.sensordata), reading)


def test_nonzero_action_moves_the_plant_and_updates_sensors(sample):
    observation = sample.reset()
    actions = np.zeros((1, 31))
    index = sample.joint_names.index("left_knee_pitch_joint")
    actions[0, index] = 0.5
    updated, reward, done, timeout, _ = sample.step(actions)
    assert not done[0] and not timeout[0]
    assert np.isfinite(reward[0])
    assert sample.data.time == pytest.approx(0.02)
    assert abs(updated[0, 6 + index] - observation[0, 6 + index]) > 0.005


def test_cli_trains_and_evaluates_in_separate_processes(tmp_path):
    run_dir = tmp_path / "run"

    def command(*args, check=True):
        return subprocess.run(
            [sys.executable, str(TRAINER / "train.py"), *args],
            cwd=tmp_path, check=check, text=True, capture_output=True, timeout=45,
        )

    train = command("train", "--output", str(run_dir), "--steps", "64")
    run = json.loads(train.stdout)
    assert run["contract"]["observation_dim"] == 68
    assert len(run["contract"]["joint_order"]) == 31
    metrics = (run_dir / "metrics.jsonl").read_text().splitlines()
    assert json.loads(metrics[-1])["steps"] == 64
    assert (run_dir / "ppo.zip").is_file()

    result = command("evaluate", "--run", str(run_dir), "--episodes", "2")
    report = json.loads(result.stdout)
    assert report == json.loads((run_dir / "evaluation.json").read_text())
    assert report["seed"] != run["seed"]
    for arm in ("policy", "zero_action"):
        assert report[arm]["episodes"] == 2
        assert np.isfinite(report[arm]["mean_reward"])
        assert 0.0 <= report[arm]["fall_rate"] <= 1.0

    with (run_dir / "ppo.zip").open("ab") as file:
        file.write(b"tampered")
    invalid = command("evaluate", "--run", str(run_dir), check=False)
    assert invalid.returncode == 1 and "Checkpoint SHA-256 differs" in invalid.stderr
