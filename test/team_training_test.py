import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from trainers.team.train import FormationPolicy


TRAINER = Path(__file__).resolve().parents[1] / "trainers" / "team" / "train.py"
SNAPSHOT = TRAINER.with_name("snapshot.json")


class TeamTrainingTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(prefix="efc-team-training-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.run_path = self.root / "run"

    def invoke(self, *args, succeeds=True):
        result = subprocess.run(
            [sys.executable, "-I", str(TRAINER), *map(str, args)],
            capture_output=True, text=True, timeout=10,
        )
        if succeeds:
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        self.assertNotEqual(result.returncode, 0)
        return result.stderr

    def test_default_train_evaluate_and_load(self):
        run = self.invoke("train", "--output", self.run_path)
        report = self.invoke("evaluate", "--run", self.run_path)
        self.assertEqual(json.loads((self.run_path / "evaluation.json").read_text()), report)
        self.assertEqual(report["dataset"]["samples"], 80)
        self.assertNotEqual(run["dataset"]["sha256"], report["dataset"]["sha256"])
        self.assertEqual(report["checkpoint_sha256"], run["checkpoint_sha256"])
        self.assertLess(report["policy"]["mean_target_error_m"],
                        report["static_baseline"]["mean_target_error_m"] * 0.1)
        metrics = [json.loads(line) for line in (self.run_path / "metrics.jsonl").read_text().splitlines()]
        self.assertEqual((metrics[0]["event"], metrics[-1]["event"]), ("start", "end"))
        self.assertEqual(metrics[-1]["steps"], run["steps"])

        snapshot = json.loads(SNAPSHOT.read_text())
        policy = FormationPolicy.load(self.run_path / "checkpoint.json")
        prediction = self.invoke("predict", "--run", self.run_path, "--input", SNAPSHOT)
        self.assertEqual(prediction["assignments"], policy.predict(snapshot)["assignments"])
        self.assertEqual(prediction["checkpoint_sha256"], run["checkpoint_sha256"])
        # ID order does not define roles; each role goes to a different player.
        self.assertDictEqual(
            {row["player_id"]: row["role"] for row in prediction["assignments"]},
            {"blue-1": "press", "blue-2": "left_support", "blue-3": "right_support"},
        )
        snapshot["players"].reverse()
        self.assertEqual(policy.predict(snapshot)["assignments"], prediction["assignments"])
        snapshot["ball"] = {"x": -2.0, "y": 0.2}
        self.assertTrue(all(row["target"]["x"] < 0 for row in policy.predict(snapshot)["assignments"]))

    def test_custom_labels_replace_the_fixture(self):
        train = self.root / "train.jsonl"
        heldout = self.root / "heldout.jsonl"
        snapshot = json.loads(SNAPSHOT.read_text())
        targets = {"press": {"x": -1.0, "y": -2.0}, "left_support": {"x": -2.0, "y": 2.0},
                   "right_support": {"x": -3.0, "y": -3.0}}
        row = {"episode_id": "match-01", "snapshot": snapshot, "targets": targets}
        train.write_text(json.dumps(row) + "\n")
        snapshot["ball"]["x"] += 0.2
        heldout.write_text(json.dumps({**row, "episode_id": "match-02"}) + "\n")
        self.invoke("train", "--output", self.run_path, "--data", train)
        self.assertEqual((self.run_path / "training.jsonl").read_bytes(), train.read_bytes())
        report_file = self.root / "custom-eval.json"
        report = self.invoke("evaluate", "--run", self.run_path, "--data", heldout, "--output", report_file)
        self.assertEqual(report["dataset"]["kind"], "labeled")
        self.assertEqual(report["policy"]["mean_target_error_m"], 0.0)
        self.assertEqual(json.loads(report_file.read_text()), report)
        self.assertIn("identical to training data",
                      self.invoke("evaluate", "--run", self.run_path, "--data", train, succeeds=False))
        heldout.write_text(json.dumps(row) + "\n")
        self.assertIn("episode_id values overlap",
                      self.invoke("evaluate", "--run", self.run_path, "--data", heldout, succeeds=False))
        self.assertIn("requires a separate --data holdout",
                      self.invoke("evaluate", "--run", self.run_path, succeeds=False))

    def test_rejects_invalid_inputs_and_checkpoint_mismatch(self):
        bad_data = self.root / "bad.jsonl"
        snapshot = json.loads(SNAPSHOT.read_text())
        snapshot["players"][0]["id"] = snapshot["players"][1]["id"]
        bad_data.write_text(json.dumps({"episode_id": "bad", "snapshot": snapshot, "targets": {}}) + "\n")
        self.assertIn("data line 1", self.invoke("train", "--output", self.run_path,
                                                "--data", bad_data, succeeds=False))
        self.assertFalse(self.run_path.exists())
        self.invoke("train", "--output", self.run_path)
        checkpoint = self.run_path / "checkpoint.json"
        checkpoint.write_bytes(checkpoint.read_bytes() + b"\n")
        self.assertIn("SHA-256", self.invoke("evaluate", "--run", self.run_path, succeeds=False))


if __name__ == "__main__":
    unittest.main()
