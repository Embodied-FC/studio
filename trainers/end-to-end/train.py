#!/usr/bin/env python3
"""Train or evaluate a T2 sensor-to-joint balance policy in EFC Lab."""

import argparse
from collections import deque
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter


def _bounded_integer(low, high):
    def parse(value):
        number = int(value)
        if not low <= number <= high:
            raise argparse.ArgumentTypeError(f"expected an integer between {low} and {high}")
        return number
    return parse


def _read_args():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    train = commands.add_parser("train")
    train.add_argument("--output", type=Path, required=True, help="new output directory")
    train.add_argument("--steps", type=_bounded_integer(2, 10**9), default=2048)
    train.add_argument("--seed", type=_bounded_integer(0, 2**32 - 1), default=0)
    evaluate = commands.add_parser("evaluate")
    evaluate.add_argument("--run", type=Path, required=True, help="trusted completed training directory")
    evaluate.add_argument("--episodes", type=_bounded_integer(1, 10000), default=12)
    for command in (train, evaluate):
        command.add_argument("--arena-root", type=Path, help="Arena source path (or set EFC_ARENA_ROOT)")
    return parser, parser.parse_args()


def _write_report(path, report):
    data = json.dumps(report, indent=2, allow_nan=False)
    with TemporaryDirectory(dir=path.parent) as staging:
        pending = Path(staging) / path.name
        pending.write_text(data + "\n", encoding="utf-8")
        pending.replace(path)
    print(data)


def _train(args, learner, env):
    from efc_lab.contract import digest

    output = args.output.resolve()
    contract = env.contract()
    output.mkdir(parents=True, exist_ok=False)
    start = perf_counter()
    checkpoint = learner.train(env, "cpu", args.steps, output, args.seed)
    with (output / "metrics.jsonl").open(encoding="utf-8") as stream:
        final_metrics = json.loads(deque(stream, maxlen=1).pop())
    _write_report(output / "run.json", {
        "task": contract["task"], "contract": contract,
        "learner": "cpu", "arena_root": str(env.arena_root), "seed": args.seed,
        "requested_steps": args.steps, "steps": final_metrics["steps"],
        "seconds": perf_counter() - start, "checkpoint": checkpoint.name,
        "checkpoint_sha256": digest(checkpoint),
    })


def _evaluate(args, learner, env, saved, seed):
    from efc_lab.contract import digest

    checkpoint = args.run / "ppo.zip"
    contract = env.contract()
    if saved.get("contract") != contract:
        raise ValueError("Run is not compatible with this sensor-balance task and Arena joint layout")
    if digest(checkpoint) != saved.get("checkpoint_sha256"):
        raise ValueError("Checkpoint SHA-256 differs from run.json")
    policy = learner.evaluate(env, checkpoint, args.episodes)
    # Fresh RNG with the same held-out seed gives both arms identical initial draws.
    baseline = type(env)(env.arena_root, seed)
    zero = learner.evaluate(baseline, None, args.episodes)
    _write_report(args.run / "evaluation.json", {
        "task": contract["task"], "seed": seed, "episodes": args.episodes,
        "checkpoint_sha256": saved["checkpoint_sha256"], "policy": policy, "zero_action": zero,
    })


def main():
    parser, args = _read_args()
    try:
        import torch
        from efc_lab import learner
        from balance import BalanceEnv
    except ImportError as exc:
        parser.exit(1, f"Use the Studio Lab Python environment (see lab/README.md): {exc}\n")

    # The small CPU network and one physical lane don't need a BLAS thread pool.
    torch.set_num_threads(1)
    try:
        if args.command == "train":
            _train(args, learner, BalanceEnv(args.arena_root, args.seed))
        else:
            saved = json.loads((args.run / "run.json").read_text(encoding="utf-8"))
            # Reserve a disjoint NumPy seed range for held-out initial conditions.
            train_seed = saved.get("seed")
            if type(train_seed) is not int or not 0 <= train_seed < 2**32:
                raise ValueError("Run metadata is missing a valid training seed")
            seed = train_seed + 2**32
            _evaluate(args, learner, BalanceEnv(args.arena_root, seed), saved, seed)
    except (OSError, ValueError, RuntimeError, ImportError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
