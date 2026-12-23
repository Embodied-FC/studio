"""Offline supervised formation example; no Arena or external dependencies."""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import math
from pathlib import Path
import random
from statistics import fmean, pstdev
from tempfile import NamedTemporaryFile


ROLES = ("press", "left_support", "right_support")
MODEL_SCHEMA = "efc.studio/team-formation/v1"
RUN_SCHEMA = "efc.studio/team-run/v1"
EVAL_SCHEMA = "efc.studio/team-evaluation/v1"
MAX_DATA = 8 * 1024 * 1024
MAX_ROWS = 8192
FEATURES = 4
OUTPUTS = len(ROLES) * 2


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(document):
    return json.dumps(document, ensure_ascii=False, allow_nan=False) + "\n"


def read_bytes(path, limit):
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if not 0 < len(data) <= limit:
        raise ValueError(f"{path}: expected 1 to {limit} bytes")
    return data


def number(value, *, limit=100):
    if type(value) not in (int, float) or not -limit <= value <= limit:
        raise ValueError(f"expected a finite number in [-{limit}, {limit}]")
    return float(value)


def point(obj):
    if not isinstance(obj, dict) or not {"x", "y"} <= obj.keys():
        raise ValueError("expected a point with x and y")
    return number(obj["x"]), number(obj["y"])


def parse_snapshot(snapshot):
    if not isinstance(snapshot, dict) or not {"ball", "players"} <= snapshot.keys():
        raise ValueError("snapshot requires ball and players")
    ball = point(snapshot["ball"])
    players = snapshot["players"]
    if not isinstance(players, list) or len(players) != len(ROLES):
        raise ValueError("snapshot requires exactly three players")
    by_id = {}
    for player in players:
        player_id = player.get("id") if isinstance(player, dict) else None
        if (not isinstance(player_id, str) or not 1 <= len(player_id) <= 64
                or not player_id.strip() or player_id in by_id):
            raise ValueError("players require unique nonempty string IDs (up to 64 characters)")
        by_id[player_id] = point(player)
    return ball, sorted(by_id.items())


def features(ball, players):
    return (*ball, fmean(p[0] for _, p in players), fmean(p[1] for _, p in players))


def make_fixture(split, seed):
    rng = random.Random(seed)
    rows = []
    for index in range(240 if split == "train" else 80):
        bx, by = rng.uniform(-4, 4), rng.uniform(-2.5, 2.5)
        gx, gy = rng.uniform(-4, 4), rng.uniform(-2, 2)
        players = [
            {"id": str(i + 1), "x": gx + rng.uniform(-1.4, 1.4), "y": gy + offset}
            for i, offset in enumerate((-1.2, 0.0, 1.2))
        ]
        targets = {
            "press": {"x": bx - 0.45, "y": by},
            "left_support": {"x": 0.6 * bx + 0.4 * gx - 1.3, "y": 0.5 * by + 0.5 * gy + 1.3},
            "right_support": {"x": 0.6 * bx + 0.4 * gx - 1.3, "y": 0.5 * by + 0.5 * gy - 1.3},
        }
        rows.append(encode({"episode_id": f"synthetic/{split}/{seed}/{index}",
                            "snapshot": {"ball": {"x": bx, "y": by}, "players": players},
                            "targets": targets}))
    return "".join(rows).encode()


def parse_dataset(raw, split, kind):
    samples, episodes = [], set()
    for line_number, line in enumerate(raw.decode("utf-8-sig").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            episode = row["episode_id"]
            if not isinstance(episode, str) or not episode.strip() or len(episode) > 120:
                raise ValueError("episode_id must be a nonempty string of up to 120 characters")
            inputs = features(*parse_snapshot(row["snapshot"]))
            targets = row["targets"]
            if not isinstance(targets, dict) or set(targets) != set(ROLES):
                raise ValueError(f"targets must contain exactly {', '.join(ROLES)}")
            values = tuple(v for role in ROLES for v in point(targets[role]))
        except (KeyError, TypeError, ValueError) as error:
            raise ValueError(f"data line {line_number}: {error}") from error
        samples.append((inputs, values))
        episodes.add(episode)
        if len(samples) > MAX_ROWS:
            raise ValueError(f"dataset exceeds {MAX_ROWS} records")
    if not samples:
        raise ValueError("dataset contains no records")
    return samples, {"kind": kind, "split": split, "samples": len(samples),
                     "episodes": len(episodes), "sha256": digest(raw)}, episodes


def dataset(path, split, seed):
    raw = read_bytes(path, MAX_DATA) if path else make_fixture(split, seed)
    return (*parse_dataset(raw, split, "labeled" if path else "synthetic"), raw)


def normalized(inputs, mean, scale):
    return (1.0, *((x - m) / s for x, m, s in zip(inputs, mean, scale)))


def predict_points(weights, inputs):
    return tuple(sum(w * x for w, x in zip(row, inputs)) for row in weights)


def error_stats(samples, predict):
    total = [0.0] * len(ROLES)
    for inputs, targets in samples:
        estimate = predict(inputs)
        for index in range(len(ROLES)):
            i = 2 * index
            total[index] += math.hypot(estimate[i] - targets[i], estimate[i + 1] - targets[i + 1])
    by_role = {role: error / len(samples) for role, error in zip(ROLES, total)}
    return {"mean_target_error_m": fmean(by_role.values()), "by_role_m": by_role}


def fit(samples, steps, report):
    columns = tuple(zip(*(inputs for inputs, _ in samples)))
    mean = [fmean(column) for column in columns]
    scale = [max(pstdev(column), 1.0) for column in columns]
    baseline = [fmean(column) for column in zip(*(targets for _, targets in samples))]
    weights = [[target] + [0.0] * FEATURES for target in baseline]
    prepared = [(normalized(inputs, mean, scale), targets) for inputs, targets in samples]
    # The squared-error gradient is affine in the weights. Precompute the
    # feature second moments and feature/label products for full batch updates.
    dimension = FEATURES + 1
    gram = [[fmean(x[i] * x[j] for x, _ in prepared) for j in range(dimension)]
            for i in range(dimension)]
    cross = [[fmean(x[j] * y[i] for x, y in prepared) for j in range(dimension)]
             for i in range(OUTPUTS)]
    for step in range(steps + 1):
        if step in (0, steps) or step % max(1, steps // 20) == 0:
            report(step, error_stats(prepared, lambda x: predict_points(weights, x)))
        if step == steps:
            break
        weights = [
            [w - 0.15 * (sum(g * v for g, v in zip(row, old)) - c)
             for w, row, c in zip(old, gram, right)]
            for old, right in zip(weights, cross)
        ]
    return {"schema": MODEL_SCHEMA, "roles": list(ROLES), "mean": mean, "scale": scale,
            "weights": weights, "baseline": baseline}


def vector(values, size):
    if not isinstance(values, list) or len(values) != size:
        raise ValueError(f"checkpoint requires vectors of length {size}")
    return tuple(number(value, limit=100_000) for value in values)


class FormationPolicy:
    """Load a versioned checkpoint and assign one coordinated target per player."""

    def __init__(self, checkpoint):
        if (not isinstance(checkpoint, dict) or checkpoint.get("schema") != MODEL_SCHEMA
                or checkpoint.get("roles") != list(ROLES)):
            raise ValueError("unsupported Team checkpoint schema or roles")
        self.mean = vector(checkpoint.get("mean"), FEATURES)
        self.scale = vector(checkpoint.get("scale"), FEATURES)
        self.baseline = vector(checkpoint.get("baseline"), OUTPUTS)
        weights = checkpoint.get("weights")
        if min(self.scale) < 1.0 or not isinstance(weights, list) or len(weights) != OUTPUTS:
            raise ValueError("invalid Team checkpoint scale or weights")
        self.weights = tuple(vector(row, FEATURES + 1) for row in weights)

    @classmethod
    def load(cls, checkpoint_path):
        """Load checkpoint.json directly when a match adapter already has a path."""
        return cls(json.loads(read_bytes(Path(checkpoint_path), 32 * 1024)))

    def targets(self, inputs):
        return predict_points(self.weights, normalized(inputs, self.mean, self.scale))

    def predict(self, snapshot):
        ball, players = parse_snapshot(snapshot)
        flat = self.targets(features(ball, players))
        slots = tuple(zip(flat[::2], flat[1::2]))
        # A joint assignment avoids independently sending multiple players to one role.
        def cost(assignment):
            return sum((px - tx) ** 2 + (py - ty) ** 2
                       for ((_, (px, py)), (tx, ty)) in zip(assignment, slots))

        best = min(itertools.permutations(players), key=cost)
        assignments = [{"player_id": player_id, "role": role, "target": {"x": x, "y": y}}
                       for role, (player_id, _), (x, y) in zip(ROLES, best, slots)]
        return {"assignments": sorted(assignments, key=lambda value: value["player_id"])}


def write_new(path, doc):
    with path.open("x", encoding="utf-8") as text:
        text.write(encode(doc))


def replace_report(path, doc):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as text:
        temporary = Path(text.name)
        try:
            text.write(encode(doc))
            text.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def train(args):
    samples, provenance, _, raw = dataset(args.data, "train", args.seed)
    args.output.mkdir(parents=True, exist_ok=False)
    with (args.output / "training.jsonl").open("xb") as frozen:
        frozen.write(raw)
    with (args.output / "metrics.jsonl").open("x", encoding="utf-8") as metrics:
        def report(step, stats):
            event = "start" if step == 0 else "end" if step == args.steps else "progress"
            metrics.write(encode({"schema_version": 1, "event": event, "steps": step,
                                  "target_steps": args.steps, **stats}))
            metrics.flush()

        checkpoint = fit(samples, args.steps, report)
    model = encode(checkpoint).encode("utf-8")
    with (args.output / "checkpoint.json").open("xb") as artifact:
        artifact.write(model)
    run = {"schema": RUN_SCHEMA, "status": "succeeded", "seed": args.seed, "steps": args.steps,
           "dataset": provenance, "checkpoint": "checkpoint.json", "checkpoint_sha256": digest(model)}
    write_new(args.output / "run.json", run)
    return run


def load_run(run_path):
    run = json.loads(read_bytes(run_path / "run.json", 32 * 1024))
    if (not isinstance(run, dict) or run.get("schema") != RUN_SCHEMA
            or run.get("status") != "succeeded" or run.get("checkpoint") != "checkpoint.json"
            or type(run.get("seed")) is not int or not 0 <= run["seed"] < 2**32
            or not isinstance(run.get("dataset"), dict)
            or run["dataset"].get("kind") not in ("synthetic", "labeled")
            or not isinstance(run["dataset"].get("sha256"), str)):
        raise ValueError("expected a completed Team training run")
    model = read_bytes(run_path / "checkpoint.json", 32 * 1024)
    if digest(model) != run.get("checkpoint_sha256"):
        raise ValueError("Team checkpoint SHA-256 does not match run.json")
    return run, FormationPolicy(json.loads(model))


def evaluate(args):
    run, policy = load_run(args.run)
    if run["dataset"]["kind"] == "labeled" and args.data is None:
        raise ValueError("a run trained on labeled data requires a separate --data holdout")
    samples, provenance, heldout_episodes, _ = dataset(args.data, "heldout", run["seed"] + 2**32)
    if provenance["sha256"] == run["dataset"]["sha256"]:
        raise ValueError("evaluation dataset is identical to training data; use held-out snapshots")
    frozen_train = read_bytes(args.run / "training.jsonl", MAX_DATA)
    if digest(frozen_train) != run["dataset"]["sha256"]:
        raise ValueError("training.jsonl SHA-256 does not match run.json")
    _, _, train_episodes = parse_dataset(frozen_train, "train", run["dataset"]["kind"])
    if train_episodes & heldout_episodes:
        raise ValueError("training and evaluation episode_id values overlap; split by episode")
    result = {"schema": EVAL_SCHEMA, "dataset": provenance,
              "checkpoint_sha256": run["checkpoint_sha256"],
              "policy": error_stats(samples, policy.targets),
              "static_baseline": error_stats(samples, lambda _inputs: policy.baseline)}
    if args.output:
        write_new(args.output, result)
    else:
        replace_report(args.run / "evaluation.json", result)
    return result


def bounded_int(low, high):
    def parse(text):
        value = int(text)
        if not low <= value <= high:
            raise argparse.ArgumentTypeError(f"expected an integer in [{low}, {high}]")
        return value
    return parse


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    training = commands.add_parser("train", help="learn formation targets from labeled snapshots")
    training.add_argument("--output", type=Path, required=True, help="new run directory")
    training.add_argument("--data", type=Path, help="training JSONL (default: synthetic fixture)")
    training.add_argument("--seed", type=bounded_int(0, 2**32 - 1), default=0)
    training.add_argument("--steps", type=bounded_int(1, 2000), default=120)
    evaluation = commands.add_parser("evaluate", help="compare a run against a fixed formation")
    evaluation.add_argument("--run", type=Path, required=True)
    evaluation.add_argument("--data", type=Path, help="held-out JSONL (default: synthetic fixture)")
    evaluation.add_argument("--output", type=Path, help="new report file (default: <run>/evaluation.json)")
    prediction = commands.add_parser("predict", help="assign roles and targets for one snapshot")
    prediction.add_argument("--run", type=Path, required=True)
    prediction.add_argument("--input", type=Path, required=True, help="snapshot JSON object")
    args = parser.parse_args()
    try:
        if args.command == "train":
            result = train(args)
        elif args.command == "evaluate":
            result = evaluate(args)
        else:
            run, policy = load_run(args.run)
            snapshot = json.loads(read_bytes(args.input, 32 * 1024))
            result = {**policy.predict(snapshot), "checkpoint_sha256": run["checkpoint_sha256"]}
    except (OSError, ValueError) as error:
        parser.exit(1, f"Team: {error}\n")
    print(encode(result), end="")


if __name__ == "__main__":
    main()
