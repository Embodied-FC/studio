"""Studio's local Walk Starter recipe, called by Arena's Academy bridge."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import stat
from tempfile import NamedTemporaryFile, TemporaryDirectory
from uuid import uuid4


STEPS = 4096
EPISODES = 20
SECONDS = 5
ACTIONS = ("train", "evaluate", "adopt", "tryout")
RUN_ID = re.compile(r"academy-\d{8}T\d{12}Z-[a-f0-9]{8}")


def _new_id() -> str:
    return f"academy-{datetime.now(timezone.utc):%Y%m%dT%H%M%S%fZ}-{uuid4().hex[:8]}"


def _directory(path: Path, *, create: bool = False) -> Path:
    if create:
        path.mkdir(exist_ok=True, mode=0o700)
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"Expected a local directory: {path}")
    return path


def _file(path: Path) -> Path:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a local file: {path}")
    return path


def _write_json(path: Path, result: dict) -> None:
    encoded = json.dumps(result, ensure_ascii=False, allow_nan=False, default=str, indent=2)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as staged:
        temporary = Path(staged.name)
        try:
            staged.write(encoded + "\n")
            staged.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


@contextmanager
def _exclusive(base: Path):
    flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(base / ".workspace.lock", flags, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Invalid Academy workspace lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Another Academy operation is running in this workspace") from None
        yield
    finally:
        os.close(fd)


def run_action(arena_root: Path, action: str, run_id: str | None = None) -> dict:
    root = arena_root.resolve(strict=True)
    _file(root / "workbench" / "app.py")
    starter = _directory(root.parent / "Walk-Starter")
    _file(starter / "efc.yaml")
    base = _directory(_directory(starter / "runs", create=True) / "academy", create=True)
    with _exclusive(base):
        previous = os.environ.get("EFC_ARENA_ROOT")
        os.environ["EFC_ARENA_ROOT"] = str(root)
        try:
            return _run_locked(root, starter, base, action, run_id)
        finally:
            if previous is None:
                del os.environ["EFC_ARENA_ROOT"]
            else:
                os.environ["EFC_ARENA_ROOT"] = previous


def _adopt_team(receipt: Path, training: Path, lab) -> dict:
    from .studio import load_team

    project = receipt / "team"
    team = project / "team.json"
    previous = project.exists() or project.is_symlink()
    skill = None
    if previous:
        _directory(project)
        try:
            _file(project / "efc.yaml")
            skill = load_team(_file(team))
            if skill.name != "AcademyWalk":
                raise ValueError("Unexpected skill in the Academy team")
        except (FileNotFoundError, ValueError):
            skill = None

    if skill is None:
        with TemporaryDirectory(dir=receipt, prefix=".adopting-") as scratch:
            staged_project = Path(scratch) / "team"
            staged_project.mkdir(mode=0o700)
            (staged_project / "efc.yaml").write_text(
                "version: 1\nname: Academy Walk Team\n", encoding="utf-8",
            )
            lab("export", training, "--name", "AcademyWalk", "--project", staged_project,
                "--output", Path(scratch) / "package")
            skill = load_team(staged_project / "team.json")
            if previous:
                # Preserve an incomplete team left by an older Academy.
                project.rename(receipt / f".team-incomplete-{uuid4().hex}")
            staged_project.rename(project)
    # A retry after publishing the folder but before writing status.json
    # reuses the complete team instead of exporting or replacing it.
    return {"team": str(team), "skill_name": skill.name, "policy_sha256": skill.sha256}


def _run_locked(root: Path, starter: Path, base: Path, action: str, run_id: str | None) -> dict:
    from .cli import parser, run

    cli = parser()

    def lab(*args):
        return run(cli.parse_args(["lab", *map(str, args)]))

    if action == "train":
        task_path = _file(_directory(starter / "tasks") / "walk.py")
        # The Lab parser reads the Python DSL statically. This also prevents
        # changing this Academy recipe into a different kind of task.
        from .runtime_dsl import resolve_task

        if resolve_task(str(task_path)).task != "t2/walk":
            raise ValueError("Walk Starter requires its T2 walking task")
        run_id = _new_id()
        receipt = _directory(base / run_id, create=True)
        train = lab("train", task_path, "--device", "cpu", "--num-envs", 4, "--workers", 2,
                    "--steps", STEPS, "--seed", 0, "--output", receipt / "training")
        result = {"id": run_id, "train": train, "evaluation": None,
                  "adoption": None, "tryout": None}
    else:
        if run_id is None or not RUN_ID.fullmatch(run_id):
            raise ValueError("Invalid Academy run ID")
        receipt = _directory(base / run_id)
        training = _directory(receipt / "training")
        result = json.loads(_file(receipt / "status.json").read_text(encoding="utf-8"))
        if result.get("id") != run_id:
            raise ValueError("Academy receipt does not match its run")
        if action == "evaluate":
            result["evaluation"] = {
                "lab": lab("evaluate", training, "--episodes", EPISODES),
                "arena": lab("evaluate", training, "--target", "arena", "--scenario",
                             "walking-test", "--seconds", SECONDS),
            }
        elif action == "adopt":
            if result["evaluation"] is None:
                raise ValueError("Evaluate the Academy run before adopting it")
            if result.get("adoption") is not None:
                return result
            result["adoption"] = _adopt_team(receipt, training, lab)
        elif action == "tryout":
            if result["adoption"] is None:
                raise ValueError("Adopt the Academy skill before trying it out")
            from .match import run_match
            from .studio import load_team

            team = _file(_directory(receipt / "team") / "team.json")
            if load_team(team).sha256 != result["adoption"]["policy_sha256"]:
                raise ValueError("The Academy team no longer uses the adopted policy")
            replay = _directory(receipt / f"tryout-{uuid4().hex[:12]}", create=True)
            result["tryout"] = run_match(
                team=team, arena_root=root, seconds=SECONDS, output=replay / "match.json",
                record=replay / "replay", capture_trajectory=True,
            )
        else:
            raise ValueError("Unknown Academy action")
    _write_json(receipt / "status.json", result)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=ACTIONS)
    parser.add_argument("--arena-root", required=True, type=Path)
    parser.add_argument("--run-id")
    args = parser.parse_args()
    try:
        print(json.dumps(run_action(args.arena_root, args.action, args.run_id),
                         ensure_ascii=False, allow_nan=False, default=str))
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
