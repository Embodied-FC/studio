"""Run booster_lab's registered t2_ao from its checkout, using a PLAY target."""

import argparse
import ast
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import runpy
import subprocess
import sys


TASK = "t2_ao"
WEIGHTS = ("progress_weight", "goal_weight", "collision_weight", "timeout_weight")
APPROXIMATION = (
    "PLAY distance and local bearing approximate a ground-plane goal at reset. "
    "Yaw starts at zero. AO samples its own obstacles and retains its curriculum; "
    "this is not an exact replay of the selected frame."
)


def check_recipe(recipe):
    if recipe["kind"] != "brain.ao.v1":
        raise ValueError("Expected brain.ao.v1")
    target = recipe["target"]
    for name, value, minimum in (
        ("seed", recipe["seed"], 0), ("iterations", recipe["iterations"], 1),
        ("environments", recipe["environments"], 1), ("tick", target["tick"], 0),
    ):
        if type(value) is not int or value < minimum:
            raise ValueError(f"{name} must be an integer >= {minimum}")
    for key in ("distance", "bearing", *WEIGHTS):
        value = (recipe["reward"] if key in WEIGHTS else target)[key]
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(f"{key} must be a finite number")
    if target["distance"] <= 1:
        raise ValueError("Target distance must exceed the 1 m goal radius")
    gait = Path(recipe["gait"])
    if not gait.is_absolute() or not gait.is_file() or not gait.stat().st_size:
        raise ValueError(f"Expected an absolute, non-empty gait checkpoint: {gait}")


def check_trainer(root):
    train = root / "legged_lab/scripts/train.py"
    registry = root / "legged_lab/envs/__init__.py"
    for file in (train, registry, root / "legged_lab/envs/booster/t2_AO_env.py"):
        if not file.is_file() or root not in file.resolve().parents:
            raise ValueError(f"Expected booster_lab yuan/AO checkout in cwd: missing local {file}")
    tree = ast.parse(registry.read_text(encoding="utf-8"))
    if not any(
        isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
        and call.func.attr == "register" and call.args
        and isinstance(call.args[0], ast.Constant) and call.args[0].value == TASK
        for call in ast.walk(tree)
    ):
        raise ValueError(f"No {TASK} registration in {registry}")

    # Editable installs and PYTHONPATH often point at a different worktree.
    sys.path[:0] = [str(root), str(root / "rsl_rl")]
    for name, parent in (("legged_lab", root), ("rsl_rl", root / "rsl_rl")):
        expected = parent / name / "__init__.py"
        spec = importlib.util.find_spec(name)
        if not spec or not spec.origin or Path(spec.origin).resolve() != expected:
            raise ValueError(f"Expected local module {expected}; check the configured trainer checkout")
    return train


def configure(env, recipe):
    target = recipe["target"]
    env.low_level_policy_path = recipe["gait"]
    env.start_xy_yaw = (*env.start_xy_yaw[:2], 0.0)
    env.randomize_start_yaw = False
    env.goal_distance_range = (float(target["distance"]),) * 2
    env.goal_bearing_range = (float(target["bearing"]),) * 2
    for name in WEIGHTS:
        if not hasattr(env.reward, name):
            raise ValueError(f"Missing AO reward: {name}")
        setattr(env.reward, name, float(recipe["reward"][name]))


def revision(root):
    try:
        return subprocess.check_output(
            ["git", "-C", str(root), "rev-parse", "HEAD"], stderr=subprocess.DEVNULL, text=True
        ).strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recipe", type=Path)
    parser.add_argument("--check", action="store_true", help="Validate inputs without Isaac Lab or GPU")
    args = parser.parse_args()
    root = Path.cwd()
    recipe_path = args.recipe.resolve()
    try:
        recipe = json.loads(recipe_path.read_text(encoding="utf-8"))
        check_recipe(recipe)
        train = check_trainer(root)
    except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
        parser.error(str(error))

    command = [
        str(train), "--task", TASK, "--headless", "--seed", str(recipe["seed"]),
        "--num_envs", str(recipe["environments"]), "--max_iterations", str(recipe["iterations"]),
        "--save_path", str(recipe_path.parent),
    ]
    provenance = {
        "task": TASK, "trainer": str(root), "revision": revision(root), "python": sys.executable,
        "argv": command, "recipe": recipe, "approximation": APPROXIMATION,
        "train_sha256": hashlib.sha256(train.read_bytes()).hexdigest(),
    }
    print(json.dumps(provenance, ensure_ascii=False), flush=True)
    if args.check:
        return
    (recipe_path.parent / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    sys.dont_write_bytecode = True
    sys.argv = command
    module = runpy.run_path(str(train), run_name="brain_ao_train")
    try:
        registry = module["task_registry"]
        env, _ = registry.get_cfgs(TASK)
        configure(env, recipe)
        if registry.get_cfgs(TASK)[0] is not env:
            raise RuntimeError("Trainer registry does not retain the configured environment")
        module["train"]()
    finally:
        module["simulation_app"].close()


if __name__ == "__main__":
    main()
