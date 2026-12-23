"""Train and load a small offline football decision policy using only Python."""

import argparse
from dataclasses import dataclass
from hashlib import sha256
import json
import math
from pathlib import Path
import random
from tempfile import NamedTemporaryFile


TASK = "decision/choice"
FORMAT = "efc-decision-choice-v1"
ACTIONS = ("pass", "shoot", "move")
FEATURES = ("bias", "possession", "shot_quality", "pass_quality", "pressure")
POSSESSION_FEATURE = FEATURES.index("possession")
MAX_BYTES = 32 * 1024 * 1024
MAX_ROWS = 8192
FIELD_X, FIELD_Y = 7.0, 4.5


def json_line(value):
    return json.dumps(value, allow_nan=False, ensure_ascii=False, sort_keys=True) + "\n"


def write_json(path, value):
    path.write_text(json_line(value), encoding="utf-8")


def read_bytes(path, limit=MAX_BYTES):
    with path.open("rb") as stream:
        payload = stream.read(limit + 1)
    if len(payload) > limit:
        raise ValueError(f"{path}: file exceeds {limit} bytes")
    return payload


def number(value):
    if type(value) in (int, float):
        try:
            result = float(value)
            if math.isfinite(result):
                return result
        except OverflowError:
            pass
    raise ValueError("expected a finite number")


def position(value):
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("each position must be [x, y] in metres")
    x, y = map(number, value)
    if abs(x) > FIELD_X or abs(y) > FIELD_Y:
        raise ValueError("position is outside the 14 × 9 m example pitch")
    return x, y


@dataclass(frozen=True)
class State:
    player: tuple
    ball: tuple
    teammates: tuple
    opponents: tuple
    has_ball: bool


def parse_state(raw):
    if not isinstance(raw, dict) or type(raw.get("has_ball")) is not bool:
        raise ValueError("state has_ball must be a boolean")

    def players(key, limit):
        group = raw.get(key)
        if not isinstance(group, list) or len(group) > limit:
            raise ValueError(f"state {key} must be a list of up to {limit} positions")
        return tuple(map(position, group))

    player, ball = position(raw.get("self")), position(raw.get("ball"))
    if raw["has_ball"] and math.dist(player, ball) > 0.8:
        raise ValueError("a player in possession must be within 0.8 m of the ball")
    return State(player, ball, players("teammates", 10), players("opponents", 11), raw["has_ball"])


def clearance(start, end, opponents):
    """Distance from the nearest defender to the finite ball path, capped at 1.2 m."""
    dx, dy = end[0] - start[0], end[1] - start[1]
    length_squared = dx * dx + dy * dy
    if length_squared == 0:
        return 0.0
    closest = 1.2
    for x, y in opponents:
        fraction = ((x - start[0]) * dx + (y - start[1]) * dy) / length_squared
        fraction = max(0.0, min(1.0, fraction))
        closest = min(closest, math.dist((x, y), (start[0] + fraction * dx, start[1] + fraction * dy)))
    return closest


def features(state):
    ball, opponents = state.ball, state.opponents
    goal = (FIELD_X, 0.0)
    pressure = max(0.0, 1.0 - min((math.dist(state.player, p) for p in opponents), default=2.0) / 2.0)
    shot = max(0.0, 1.0 - math.dist(ball, goal) / 7.0) * clearance(ball, goal, opponents) / 1.2
    passes = []
    for teammate in state.teammates:
        distance = math.dist(ball, teammate)
        advance = max(0.0, teammate[0] - ball[0])
        quality = 1.5 * advance / (1.0 + distance) * max(0.0, 1.0 - distance / 10.0)
        passes.append(quality * clearance(ball, teammate, opponents) / 1.2)
    # Keep ownership as an input; without possession neither on-ball action is usable.
    return (1.0, float(state.has_ball), shot * state.has_ball,
            max(passes, default=0.0) * state.has_ball, pressure)


def teacher(state):
    _, possession, shot, passing, pressure = features(state)
    if not possession:
        return "move"
    shot_value = shot - 0.32 - 0.12 * pressure
    pass_value = passing - 0.40 + 0.10 * pressure
    if max(shot_value, pass_value) <= 0.0:
        return "move"
    return "shoot" if shot_value >= pass_value else "pass"


def fixture(split, seed):
    # Distinct seeds and episode ids; each generated episode contributes one frame.
    split_seed = 2 * seed + (split == "holdout")
    rng = random.Random(split_seed)
    count = 900 if split == "train" else 360

    def location(x, y):
        return [max(-FIELD_X, min(x, FIELD_X)), max(-FIELD_Y, min(y, FIELD_Y))]

    rows = []
    for i in range(count):
        has_ball = rng.random() < 0.82
        x, y = rng.uniform(-6, 6.7), rng.uniform(-3.8, 3.8)
        ball = location(x + rng.uniform(0, 0.35), y + rng.uniform(-0.15, 0.15)) if has_ball else (
            location(x + rng.uniform(-4, 3), y + rng.uniform(-3, 3))
        )
        teammates = [location(x + rng.uniform(-2, 5), y + rng.uniform(-4, 4)) for _ in range(2)]
        opponents = [location(x + rng.uniform(-3, 6), y + rng.uniform(-5, 5)) for _ in range(3)]
        if rng.random() < 0.3:
            fraction = rng.uniform(0.25, 0.7)
            opponents[0] = location(ball[0] + fraction * (FIELD_X - ball[0]),
                                    ball[1] * (1 - fraction) + rng.uniform(-0.6, 0.6))
        raw = {"self": [x, y], "ball": ball, "has_ball": has_ball,
               "teammates": teammates, "opponents": opponents}
        rows.append(json_line({"episode_id": f"fixture-{split_seed}-{i}", "state": raw,
                               "action": teacher(parse_state(raw))}))
    return "".join(rows).encode("utf-8")


def dataset(payload, source):
    examples, episodes = [], set()
    for line_number, line in enumerate(payload.decode("utf-8").split("\n"), 1):
        if not line.strip():
            continue
        if len(examples) == MAX_ROWS:
            raise ValueError(f"{source}: more than {MAX_ROWS} examples")
        try:
            item = json.loads(line)
            if not isinstance(item, dict) or item.get("action") not in ACTIONS:
                raise ValueError("action must be pass, shoot or move")
            episode = item.get("episode_id")
            if not isinstance(episode, str) or not episode.strip() or len(episode) > 120:
                raise ValueError("episode_id must be a non-blank string of up to 120 characters")
            state = parse_state(item.get("state"))
            if not state.has_ball and item["action"] != "move":
                raise ValueError("move is the only action allowed without possession")
            episodes.add(episode)
            examples.append((features(state), ACTIONS.index(item["action"])))
        except ValueError as error:
            raise ValueError(f"{source}:{line_number}: {error}") from error
    if not examples:
        raise ValueError(f"{source}: provide at least one example")
    return examples, episodes


def probabilities(weights, row):
    if not row[POSSESSION_FEATURE]:
        return [float(action == "move") for action in ACTIONS]
    scores = [sum(weight * value for weight, value in zip(line, row)) for line in weights]
    peak = max(scores)
    exp = [math.exp(score - peak) for score in scores]
    total = sum(exp)
    return [value / total for value in exp]


def score(weights, examples):
    confusion = [[0] * len(ACTIONS) for _ in ACTIONS]
    possession_labels = [0] * len(ACTIONS)
    correct_in_possession = 0
    loss = 0.0
    for row, label in examples:
        predicted = probabilities(weights, row)
        action = max(range(len(ACTIONS)), key=predicted.__getitem__)
        confusion[label][action] += 1
        if row[POSSESSION_FEATURE]:
            possession_labels[label] += 1
            correct_in_possession += action == label
        loss -= math.log(max(1e-300, predicted[label]))
    counts = [sum(actual) for actual in confusion]
    possession_samples = sum(possession_labels)
    return {"samples": len(examples), "accuracy": sum(row[i] for i, row in enumerate(confusion)) / len(examples),
            "majority_baseline": max(counts) / len(examples), "cross_entropy": loss / len(examples),
            "with_possession": {
                "samples": possession_samples,
                "accuracy": correct_in_possession / possession_samples if possession_samples else None,
                "majority_baseline": max(possession_labels) / possession_samples if possession_samples else None,
            },
            "confusion_matrix": dict(zip(ACTIONS, (dict(zip(ACTIONS, row)) for row in confusion)))}


def train(args):
    if not 1 <= args.steps <= 10000 or not 0 <= args.seed <= 2**32 - 1:
        raise ValueError("steps must be 1..10000; seed must be 0..4294967295")
    source = str(args.data.resolve()) if args.data else "built-in/train"
    payload = read_bytes(args.data) if args.data else fixture("train", args.seed)
    examples, episodes = dataset(payload, source)
    if {label for _, label in examples} != set(range(len(ACTIONS))):
        raise ValueError("training data must include all three actions")

    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    (output / "training.jsonl").write_bytes(payload)
    rng = random.Random(args.seed)
    weights = [[0.0] * len(FEATURES) for _ in ACTIONS]
    examples_per_step = min(64, len(examples))
    with (output / "metrics.jsonl").open("x", encoding="utf-8") as log:
        def emit(event, step, **metrics):
            log.write(json_line(dict(schema_version=1, event=event, steps=step,
                                     target_steps=args.steps, **metrics)))
            log.flush()

        emit("start", 0)
        for step in range(1, args.steps + 1):
            gradient = [[0.0] * len(FEATURES) for _ in ACTIONS]
            for row, label in rng.sample(examples, examples_per_step):
                for idx, probability in enumerate(probabilities(weights, row)):
                    error = probability - (idx == label)
                    for feature, value in enumerate(row):
                        gradient[idx][feature] += error * value
            for line, errors in zip(weights, gradient):
                for feature, error in enumerate(errors):
                    line[feature] -= 0.9 * error / examples_per_step
            if step % max(1, args.steps // 20) == 0 and step < args.steps:
                emit("progress", step, **{k: v for k, v in score(weights, examples).items()
                                         if k in ("accuracy", "cross_entropy")})
        final = score(weights, examples)
        emit("end", args.steps, accuracy=final["accuracy"], cross_entropy=final["cross_entropy"])

    checkpoint = output / "checkpoint.json"
    write_json(checkpoint, {"format": FORMAT, "features": FEATURES, "actions": ACTIONS, "weights": weights})
    result = {"schema_version": 1, "task": TASK, "checkpoint": checkpoint.name,
              "checkpoint_sha256": sha256(checkpoint.read_bytes()).hexdigest(),
              "data": {"kind": "file" if args.data else "fixture", "source": source,
                       "sha256": sha256(payload).hexdigest(), "episode_ids": sorted(episodes)},
              "seed": args.seed, "steps": args.steps, "training": final}
    write_json(output / "run.json", result)
    return {k: v for k, v in result.items() if k != "data"}


def load_weights(run, expected_hash):
    payload = read_bytes(run / "checkpoint.json", 64 * 1024)
    if not isinstance(expected_hash, str) or sha256(payload).hexdigest() != expected_hash:
        raise ValueError("checkpoint differs from the recorded SHA-256")
    checkpoint = json.loads(payload)
    if (not isinstance(checkpoint, dict) or checkpoint.get("format") != FORMAT
            or checkpoint.get("features") != list(FEATURES) or checkpoint.get("actions") != list(ACTIONS)):
        raise ValueError("unsupported Decision checkpoint format")
    weights = checkpoint.get("weights")
    if (not isinstance(weights, list) or len(weights) != len(ACTIONS)
            or any(not isinstance(row, list) or len(row) != len(FEATURES) for row in weights)):
        raise ValueError("invalid Decision checkpoint dimensions")
    decoded = [tuple(map(number, row)) for row in weights]
    if any(abs(value) > 10000 for line in decoded for value in line):
        raise ValueError("invalid Decision checkpoint coefficient")
    return decoded


def load_run(run):
    metadata = json.loads(read_bytes(run / "run.json", 8 * 1024 * 1024))
    if not isinstance(metadata, dict) or metadata.get("task") != TASK or metadata.get("schema_version") != 1:
        raise ValueError("expected a Decision training run")
    return metadata, load_weights(run, metadata.get("checkpoint_sha256"))


def evaluate(args):
    metadata, weights = load_run(args.run)
    if not args.data and metadata["data"]["kind"] != "fixture":
        raise ValueError("evaluate a custom training run with an independent --data JSONL file")
    source = str(args.data.resolve()) if args.data else "built-in/holdout"
    payload = read_bytes(args.data) if args.data else fixture("holdout", metadata["seed"])
    examples, episodes = dataset(payload, source)
    if episodes.intersection(metadata["data"]["episode_ids"]):
        raise ValueError("training and evaluation episode_id sets overlap; split by episode before training")
    digest = sha256(payload).hexdigest()
    if digest == metadata["data"]["sha256"]:
        raise ValueError("training data cannot be used for held-out evaluation")
    result = {"schema_version": 1, "task": TASK, "checkpoint_sha256": metadata["checkpoint_sha256"],
              "data_sha256": digest, "source": source, "episodes": len(episodes), "offline_only": True,
              **score(weights, examples)}
    if args.output:
        try:
            with args.output.open("x", encoding="utf-8") as stream:
                stream.write(json_line(result))
        except FileExistsError as error:
            raise ValueError("evaluation output already exists; choose a new file") from error
    else:
        output = args.run / "evaluation.json"
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=args.run, delete=False) as stream:
            temporary = Path(stream.name)
        try:
            write_json(temporary, result)
            temporary.replace(output)
        finally:
            temporary.unlink(missing_ok=True)
    return result


def predict(args):
    metadata, weights = load_run(args.run)
    state = parse_state(json.loads(read_bytes(args.input, 64 * 1024)))
    scores = dict(zip(ACTIONS, probabilities(weights, features(state))))
    action = max(scores, key=scores.__getitem__)
    return {"action": action, "probabilities": scores, "checkpoint_sha256": metadata["checkpoint_sha256"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    training = commands.add_parser("train")
    training.add_argument("--output", type=Path, required=True, help="fresh run directory")
    training.add_argument("--data", type=Path, help="supervised JSONL; defaults to the generated split")
    training.add_argument("--steps", type=int, default=500, help="mini-batch updates")
    training.add_argument("--seed", type=int, default=42)
    evaluation = commands.add_parser("evaluate")
    evaluation.add_argument("--run", type=Path, required=True)
    evaluation.add_argument("--data", type=Path, help="held-out JSONL from disjoint episodes")
    evaluation.add_argument("--output", type=Path, help="defaults to <run>/evaluation.json")
    inference = commands.add_parser("predict")
    inference.add_argument("--run", type=Path, required=True)
    inference.add_argument("--input", type=Path, required=True, help="JSON file with one unlabeled state")
    args = parser.parse_args()
    try:
        print(json_line({"train": train, "evaluate": evaluate, "predict": predict}[args.command](args)), end="")
    except (OSError, ValueError, KeyError, TypeError, RecursionError) as error:
        parser.exit(1, f"Decision: {error}\n")


if __name__ == "__main__":
    main()
