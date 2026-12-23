import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


EXAMPLE = Path(__file__).resolve().parents[1] / "trainers" / "decision"
STATES = {
    "shoot": json.loads((EXAMPLE / "example-state.json").read_text(encoding="utf-8")),
    "pass": {"self": [0, 0], "ball": [0.2, 0], "has_ball": True,
             "teammates": [[3, 0.5]], "opponents": [[0.6, -2.5], [3, -3]]},
    "move": {"self": [-0.5, 0], "ball": [2, 0], "has_ball": False,
             "teammates": [[4, 0.2]], "opponents": [[1, -0.5]]},
}


class DecisionTrainerTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run_dir = self.root / "run"

    def invoke(self, *args, error=None):
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(EXAMPLE / "train.py"), *map(str, args)],
            cwd=self.root, capture_output=True, text=True, timeout=12,
        )
        if error:
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn(error, result.stderr)
            return None
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def write_states(self, name, episode):
        path = self.root / name
        path.write_text("".join(json.dumps({"state": state, "action": action, "episode_id": episode}) + "\n"
                                for action, state in STATES.items()), encoding="utf-8")
        return path

    def test_builtin_training_held_out_accuracy_and_loaded_predictions(self):
        trained = self.invoke("train", "--output", self.run_dir)
        measured = self.invoke("evaluate", "--run", self.run_dir)
        self.assertEqual(trained["checkpoint_sha256"], measured["checkpoint_sha256"])
        self.assertEqual(measured["samples"], 360)
        self.assertTrue(measured["offline_only"])
        self.assertGreater(measured["accuracy"], measured["majority_baseline"] + 0.25)
        controlled = measured["with_possession"]
        self.assertGreater(controlled["accuracy"], controlled["majority_baseline"] + 0.25)
        self.assertGreater(measured["confusion_matrix"]["shoot"]["shoot"], 15)
        self.assertEqual(measured, json.loads((self.run_dir / "evaluation.json").read_text()))
        for action, state in STATES.items():
            with self.subTest(action=action):
                path = self.root / "state.json"
                path.write_text(json.dumps(state), encoding="utf-8")
                prediction = self.invoke("predict", "--run", self.run_dir, "--input", path)
                self.assertEqual(prediction["action"], action)
                self.assertAlmostEqual(sum(prediction["probabilities"].values()), 1.0)
        metrics = [json.loads(line) for line in (self.run_dir / "metrics.jsonl").read_text().splitlines()]
        self.assertEqual((metrics[0]["event"], metrics[0]["steps"]), ("start", 0))
        self.assertEqual((metrics[-1]["event"], metrics[-1]["steps"]), ("end", 500))

    def test_replaceable_data_and_report_require_disjoint_episodes(self):
        training = self.write_states("train.jsonl", "train-match")
        duplicate_episode = self.write_states("renamed-file.jsonl", "train-match")
        holdout = self.write_states("holdout.jsonl", "test-match")
        training_bytes = training.read_bytes()
        self.invoke("train", "--output", self.run_dir, "--data", training, "--steps", 30)
        self.assertEqual((self.run_dir / "training.jsonl").read_bytes(), training_bytes)
        self.invoke("evaluate", "--run", self.run_dir, error="independent --data")
        self.invoke("evaluate", "--run", self.run_dir, "--data", duplicate_episode, error="episode_id sets overlap")
        report = self.root / "heldout-report.json"
        result = self.invoke("evaluate", "--run", self.run_dir, "--data", holdout, "--output", report)
        self.assertEqual((result["samples"], result["episodes"]), (3, 1))
        self.assertEqual(json.loads(report.read_text()), result)
        self.invoke("evaluate", "--run", self.run_dir, "--data", holdout, "--output", report, error="already exists")

    def test_invalid_state_and_changed_checkpoint_fail(self):
        invalid = self.root / "invalid.jsonl"
        invalid.write_text(json.dumps({"state": {**STATES["shoot"], "ball": [0, 0]},
                                      "action": "shoot", "episode_id": "invalid"}) + "\n", encoding="utf-8")
        self.invoke("train", "--output", self.run_dir, "--data", invalid, error="within 0.8 m")
        self.assertFalse(self.run_dir.exists())
        self.invoke("train", "--output", self.run_dir, "--steps", 1)
        with (self.run_dir / "checkpoint.json").open("a", encoding="utf-8") as file:
            file.write("\n")
        self.invoke("predict", "--run", self.run_dir, "--input", EXAMPLE / "example-state.json",
                    error="checkpoint differs")

    def test_no_possession_rejects_kicks_as_labels_and_as_predictions(self):
        training = self.root / "train.jsonl"
        for action in ("pass", "shoot"):
            with self.subTest(action=action):
                training.write_text(json.dumps({"state": STATES["move"], "action": action,
                                                "episode_id": "invalid"}) + "\n", encoding="utf-8")
                self.invoke("train", "--output", self.run_dir, "--data", training,
                            error="only action allowed without possession")
                self.assertFalse(self.run_dir.exists())

        # All training frames have the ball and most are shots. The first update
        # strongly favours shooting, so a general classifier must not arbitrate a no-ball frame.
        move_with_ball = {**STATES["move"], "has_ball": True, "ball": STATES["move"]["self"]}
        states = [(STATES["shoot"], "shoot")] * 30 + [(STATES["pass"], "pass"), (move_with_ball, "move")]
        training.write_text("".join(json.dumps({"state": state, "action": action, "episode_id": "training"}) + "\n"
                                    for state, action in states), encoding="utf-8")
        self.invoke("train", "--output", self.run_dir, "--data", training, "--steps", 1)
        state_input = self.root / "state.json"
        state_input.write_text(json.dumps(STATES["move"]), encoding="utf-8")
        prediction = self.invoke("predict", "--run", self.run_dir, "--input", state_input)
        self.assertEqual(prediction["action"], "move")
        self.assertEqual(prediction["probabilities"], {"pass": 0.0, "shoot": 0.0, "move": 1.0})

        held_out = self.root / "heldout.jsonl"
        held_out.write_text(json.dumps({"state": STATES["move"], "action": "move",
                                        "episode_id": "held-out"}) + "\n", encoding="utf-8")
        report = self.invoke("evaluate", "--run", self.run_dir, "--data", held_out)
        self.assertEqual(report["confusion_matrix"]["move"], {"pass": 0, "shoot": 0, "move": 1})
        self.assertEqual(report["with_possession"], {"samples": 0, "accuracy": None, "majority_baseline": None})


if __name__ == "__main__":
    unittest.main()
