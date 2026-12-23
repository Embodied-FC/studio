#!/usr/bin/env python3
"""Offline, team-symmetric next-contact probe for evaluate_five.py --record matches."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from bisect import bisect_right
from pathlib import Path

import numpy as np


def features(frame, previous, teams):
    """Only observations through t. Shared features for each side, no seat IDs or intents."""
    ball = np.array(frame["ball"][:2])
    dt = frame["t"] - previous["t"] if previous else 0
    coast = (previous and previous["generation"] == frame["generation"]
             and previous["ball"] is not None and .04 <= dt <= .16)
    velocity = (ball - previous["ball"][:2]) / dt if coast else np.zeros(2)
    speed = math.hypot(*velocity)
    forward = ball + velocity * min(.5, 6 / max(.01, speed))
    rows = []
    for team in (1, 2):
        near, ahead, facing, count = 10., 10., 0., 0
        for seat, p in frame["players"].items():
            if teams[seat] != team or not (p["upright"] and p["can_act"]):
                continue
            x, y, yaw = p["pose"]
            dx, dy = ball[0] - x, ball[1] - y
            distance = math.hypot(dx, dy)
            count += distance < 2
            if distance < near:
                near = distance
                facing = (math.cos(yaw) * dx + math.sin(yaw) * dy) / max(.1, distance)
            ahead = min(ahead, math.hypot(forward[0] - x, forward[1] - y))
        rows.append([near, math.exp(-near), ahead, facing, count, min(10., speed)])
    return rows


def examples(frames, teams, events):
    """Target: first debounced touch in (t,t+1], or none. Censor incomplete windows."""
    touches = [e for e in events if e["kind"] == "touch"]
    times = [e["t"] for e in touches]
    resets = [e["t"] for e in events if e["kind"] == "referee"]
    frame_times = [f["t"] for f in frames]
    rows, distances = [], []
    prior = None
    for touch in touches:
        i = bisect_right(frame_times, touch["t"]) - 1
        if i < 0 or not frames[i]["ball"] or touch["t"] - frame_times[i] > .16:
            prior = None
            continue
        f = frames[i]
        if (prior and prior[0] != touch["seat"] and prior[1]["generation"] == f["generation"]
                and bisect_right(resets, prior[2]) == bisect_right(resets, touch["t"])):
            distances.append(math.dist(prior[1]["ball"][:2], f["ball"][:2]))
        prior = touch["seat"], f, touch["t"]
    for i, f in enumerate(frames):
        t = f["t"]
        end = round(t + 1, 6)
        if not f["ball"] or end > frame_times[-1] or bisect_right(resets, end) != bisect_right(resets, t):
            continue
        j = bisect_right(frame_times, end) - 1
        if frames[j]["generation"] != f["generation"] or end - frame_times[j] > .16:
            continue
        k = bisect_right(times, t)
        touch = touches[k] if k < len(times) and times[k] <= end else None
        label = teams[touch["seat"]] if touch else 0
        prev = frames[i-1] if i and bisect_right(resets, frames[i-1]["t"]) == bisect_right(resets, t) else None
        rows.append((i, t, features(f, prev, teams), label, touch))
    return rows, distances


def load_match(folder):
    archive = folder / "replay/analysis.json.gz"
    with gzip.open(archive) as stream:
        replay = json.load(stream)
    with (folder / "actions.jsonl").open() as stream:
        events = list(map(json.loads, stream))
    rows, distances = examples(replay["frames"], replay["teams"], events)
    if not rows:
        raise ValueError(f"No complete one-second windows: {folder}")
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return rows, distances, digest


def fit(train, test):
    import torch

    torch.set_num_threads(1)
    x = torch.tensor([r[2] for r in train + test], dtype=torch.float64)
    y = torch.tensor([r[3] for r in train])
    std, mean = torch.std_mean(x[:len(train)], dim=(0, 1), correction=0)
    std = std.clamp_min(.001)
    z = (x - mean) / std
    # None is the reference logit. Swapping teams exchanges the other two logits.
    design = torch.cat([torch.ones_like(z[:, :, :1]), z, z.flip(1)], dim=2)
    weights = torch.zeros(design.shape[2], dtype=x.dtype, requires_grad=True)
    optimizer = torch.optim.LBFGS([weights], max_iter=80, line_search_fn="strong_wolfe")

    def predict(matrix):
        return torch.nn.functional.pad(matrix @ weights, (1, 0))

    def loss():
        optimizer.zero_grad()
        error = torch.nn.functional.cross_entropy(predict(design[:len(train)]), y)
        objective = error + .001 * weights[1:].square().sum()
        objective.backward()
        return objective

    optimizer.step(loss)
    model = {"features": ["distance", "exp_neg_distance", "coast_distance", "facing", "near_2m", "speed"],
             "mean": mean.tolist(), "std": std.tolist(), "weights": weights.tolist()}
    return predict(design[len(train):]).softmax(dim=1).detach().numpy(), model


def nearest(rows, threshold):
    d = np.array([r[2] for r in rows])[:, :, 0]
    return np.where(d.min(axis=1) <= threshold, 1 + d.argmin(axis=1), 0)


def evaluate(train, test, p):
    y = np.array([r[3] for r in train])
    thresholds = np.arange(.25, 4.01, .25)
    cutoff = max(thresholds, key=lambda c: (nearest(train, c) == y).mean())
    actual = np.array([r[3] for r in test])
    counts = np.bincount(y, minlength=3)
    freq = counts / len(train)
    target = np.eye(3)[actual]
    choice = p.argmax(axis=1)
    confusion = np.zeros((3, 3), dtype=int)
    np.add.at(confusion, (actual, choice), 1)
    return {"train_n": len(train), "test_n": len(test),
            "class_order": ["none", "blue", "red"], "confusion_actual_by_predicted": confusion.tolist(),
            "majority_accuracy": float((actual == freq.argmax()).mean()),
            "nearest_threshold_m": float(cutoff),
            "nearest_accuracy": float((actual == nearest(test, cutoff)).mean()),
            "model_accuracy": float((actual == choice).mean()),
            "prior_brier": float(np.square(target - freq).sum(axis=1).mean()),
            "model_brier": float(np.square(target - p).sum(axis=1).mean())}


def whole(row):
    return abs(row[1] - round(row[1])) < 1e-6


def run(train_paths, test_path):
    train, distances, seen = [], [], set()
    for folder in train_paths:
        rows, offsets, digest = load_match(folder)
        if digest in seen:
            raise ValueError("Duplicate training replay")
        seen.add(digest)
        train.extend(filter(whole, rows))
        distances.extend(offsets)
    test, _, digest = load_match(test_path)
    if digest in seen:
        raise ValueError("Test replay already used for training")
    if not train or not any(map(whole, test)):
        raise ValueError("Both sets need at least one complete whole-second sample")
    probabilities, model = fit(train, test)
    mask = [whole(row) for row in test]
    metrics = evaluate(train, list(filter(whole, test)), probabilities[mask])
    # Isotropic zero-centred Gaussian fitted to successive distinct-player contacts.
    sigma = math.sqrt(np.mean(np.square(distances)) / 2) if distances else None
    predictions = {}
    for (i, t, _, label, touch), probs in zip(test, probabilities):
        predictions[i] = {"t": t, "p": probs.round(5).tolist(), "actual": label,
                          "seat": touch["seat"] if touch else None, "at": touch["t"] if touch else None}
    return {"archive_sha256": digest, "train": [p.name for p in train_paths], "test": test_path.name,
            "transition_n": len(distances), "transition_sigma_m": sigma,
            "metrics": metrics, "model": model, "predictions": predictions}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--train", type=Path, nargs="+", required=True)
    parser.add_argument("--test", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report = run(args.train, args.test)
    args.output.write_text(json.dumps(report, allow_nan=False, separators=(",", ":")) + "\n")
    print(json.dumps({k: v for k, v in report.items() if k not in ("predictions", "model")}, indent=2))


if __name__ == "__main__":
    main()
