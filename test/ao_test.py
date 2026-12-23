"""CPU-only interface checks for trainers/ao.py."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ADAPTER = Path(__file__).resolve().parents[1] / "trainers/ao.py"
TRAIN = """
import argparse
from pathlib import Path
from types import SimpleNamespace as Config
import json
import legged_lab, rsl_rl

assert __name__ != "__main__"
parser = argparse.ArgumentParser()
for key in ("task", "num_envs", "max_iterations", "seed", "save_path"):
    parser.add_argument("--" + key, required=True)
parser.add_argument("--headless", action="store_true")
args = parser.parse_args()
out = Path(args.save_path)
env = Config(start_xy_yaw=(2., 3., 0.6), randomize_start_yaw=True, min_num_obstacles=1,
             max_num_obstacles=5, goal_distance_range=(3., 15.), goal_bearing_range=(-3., 3.),
             reward=Config(progress_weight=0, goal_weight=0, collision_weight=0, timeout_weight=0))
task_registry = Config(get_cfgs=lambda task: {"t2_ao": (env, Config())}[task])
simulation_app = Config(close=lambda: (out / "closed").touch())

def train():
    cfg, _ = task_registry.get_cfgs(args.task)
    if args.seed == "5":
        raise RuntimeError("train failed")
    (out / "observed.json").write_text(json.dumps([args, cfg], default=vars))
"""


def write_recipe(directory):
    gait = directory / "fixture gait.pt"
    gait.write_bytes(b"fixture")
    recipe = {
        "kind": "brain.ao.v1", "seed": 42, "iterations": 10, "environments": 64,
        "gait": str(gait), "target": {"distance": 2.4, "bearing": -0.3, "tick": 32},
        "reward": {"progress_weight": 7, "goal_weight": 77, "collision_weight": -95, "timeout_weight": -11},
    }
    path = directory / "recipe.json"
    path.write_text(json.dumps(recipe))
    return path


class AdapterTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output = Path(temp.name).resolve()
        self.root = self.output / "booster lab"
        self.path = write_recipe(self.output)
        self.recipe = json.loads(self.path.read_text())
        self.other = self.output / "other"
        for module in ("legged_lab", "rsl_rl"):
            package = self.other / module
            package.mkdir(parents=True)
            (package / "__init__.py").write_text("raise AssertionError('wrong checkout')")
        for filename, contents in {
            "legged_lab/scripts/train.py": TRAIN,
            "legged_lab/envs/__init__.py": 'task_registry.register("t2_ao", AOEnv, T2AOEnvCfg(), T2AOAgentCfg())',
            "legged_lab/envs/booster/t2_AO_env.py": "",
            "legged_lab/__init__.py": "",
            "rsl_rl/rsl_rl/__init__.py": "",
        }.items():
            file = self.root / filename
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(contents)

    def invoke(self, *args):
        self.path.write_text(json.dumps(self.recipe))
        return subprocess.run(
            [sys.executable, "-u", str(ADAPTER), str(self.path), *args], cwd=self.root,
            env={**os.environ, "PYTHONPATH": str(self.other)}, capture_output=True, text=True, timeout=10,
        )

    def test_run(self):
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        args, env = json.loads((self.output / "observed.json").read_text())
        self.assertEqual(args, {"task": "t2_ao", "seed": "42", "num_envs": "64", "max_iterations": "10",
                                "save_path": str(self.output), "headless": True})
        self.assertEqual(env["start_xy_yaw"], [2, 3, 0])
        self.assertFalse(env["randomize_start_yaw"])
        self.assertEqual(env["goal_distance_range"], [2.4, 2.4])
        self.assertEqual(env["goal_bearing_range"], [-0.3, -0.3])
        self.assertEqual([env["min_num_obstacles"], env["max_num_obstacles"]], [1, 5])
        self.assertEqual(env["low_level_policy_path"], self.recipe["gait"])
        self.assertEqual(env["reward"], self.recipe["reward"])
        self.assertEqual(json.loads((self.output / "provenance.json").read_text())["recipe"], self.recipe)
        self.assertTrue((self.output / "closed").exists())

    def test_training_failure_closes_application(self):
        self.recipe["seed"] = 5
        result = self.invoke()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("train failed", result.stderr)
        self.assertTrue((self.output / "closed").exists())

    def test_check_only_and_invalid_inputs(self):
        result = self.invoke("--check")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["task"], "t2_ao")
        self.assertFalse((self.output / "observed.json").exists())
        self.assertFalse((self.output / "provenance.json").exists())
        self.recipe["target"]["distance"] = 1
        self.assertIn("goal radius", self.invoke("--check").stderr)
        self.recipe["target"]["distance"] = 2
        (self.root / "rsl_rl/rsl_rl/__init__.py").unlink()
        self.assertIn("local module", self.invoke("--check").stderr)
        (self.root / "legged_lab/envs/__init__.py").write_text("")
        self.assertIn("No t2_ao", self.invoke("--check").stderr)
        Path(self.recipe["gait"]).unlink()
        self.assertIn("gait checkpoint", self.invoke("--check").stderr)


if __name__ == "__main__":
    unittest.main()
