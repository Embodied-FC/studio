"""Freeze validated task recipes and bind their rules to Lab transitions."""

from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
from typing import Callable, Mapping

from .dsl import MAX_SOURCE_BYTES, TaskSpec, default_task, parse_task


SPEC_FILE = "task.json"
SOURCE_FILE = "task.py"
_BUILTINS = {"walk": "t2/walk", "dribble": "t2/dribble"}
_EVENTS = {"fall", "out_of_bounds", "finish", "goal"}


@dataclass(frozen=True, slots=True)
class TaskInput:
    task: str
    spec: TaskSpec | None = None
    source_path: Path | None = None
    source: bytes | None = None

    def configuration(self) -> bytes | None:
        if self.spec is None:
            return None
        return (json.dumps(self.spec.as_dict(), ensure_ascii=False, sort_keys=True,
                           indent=2, allow_nan=False) + "\n").encode("utf-8")

    def metadata(self) -> dict:
        config = self.configuration()
        return {
            "task": self.task,
            "task_name": self.spec.name if self.spec else self.task,
            "task_source": str(self.source_path) if self.source_path else None,
            "task_source_sha256": sha256(self.source).hexdigest() if self.source is not None else None,
            "task_spec_sha256": sha256(config).hexdigest() if config is not None else None,
        }

    def freeze(self, run: Path) -> None:
        config = self.configuration()
        if config is not None:
            (run / SPEC_FILE).write_bytes(config)
        if self.source is not None:
            (run / SOURCE_FILE).write_bytes(self.source)


def resolve_task(value: str) -> TaskInput:
    if value in _BUILTINS or value in _BUILTINS.values():
        task = _BUILTINS.get(value, value)
        return TaskInput(task, default_task(task))
    path = Path(value).expanduser().resolve()
    if path.suffix == ".py":
        with path.open("rb") as file:
            source = file.read(MAX_SOURCE_BYTES + 1)
        if len(source) > MAX_SOURCE_BYTES:
            raise ValueError(f"{path}: task source exceeds {MAX_SOURCE_BYTES} bytes")
        try:
            text = source.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError(f"{path}: task source must be UTF-8") from exc
        spec = parse_task(text, filename=str(path))
        return TaskInput(spec.task, spec, path, source)
    if path.name == SPEC_FILE and (path.parent / "run.json").is_file():
        return read_run_task(path.parent)
    if path.suffix == ".json":
        spec = TaskSpec.from_dict(json.loads(path.read_bytes()))
        return TaskInput(spec.task, spec)
    raise ValueError(f"unknown task {value!r}; use t2/walk, t2/dribble, or a Python task file")


def _verified(path: Path, fingerprint: str) -> bytes:
    payload = path.read_bytes()
    if sha256(payload).hexdigest() != fingerprint:
        raise ValueError(f"{path.name} does not match the training run")
    return payload


def read_run_task(run: Path, metadata: dict | None = None) -> TaskInput:
    run = Path(run)
    if metadata is None:
        metadata = json.loads((run / "run.json").read_text(encoding="utf-8"))
    task = metadata.get("task")
    if task not in _BUILTINS.values():
        raise ValueError(f"unsupported training task {task!r}")
    fingerprint = metadata.get("task_spec_sha256")
    if fingerprint is None:
        if ((run / SPEC_FILE).is_file() or (run / SOURCE_FILE).is_file()
                or metadata.get("task_source_sha256") is not None):
            raise ValueError("run is missing the frozen task fingerprint")
        return TaskInput(task)
    spec = TaskSpec.from_dict(json.loads(_verified(run / SPEC_FILE, fingerprint)))
    if spec.task != task or spec.name != metadata.get("task_name"):
        raise ValueError("frozen task metadata does not match the training run")
    source_hash = metadata.get("task_source_sha256")
    if source_hash is None and (run / SOURCE_FILE).is_file():
        raise ValueError("run is missing the task source fingerprint")
    source = _verified(run / SOURCE_FILE, source_hash) if source_hash is not None else None
    original = metadata.get("task_source")
    return TaskInput(task, spec, Path(original) if original is not None else None, source)


def score_transition(
    spec: TaskSpec,
    predicate: Callable[[str, Mapping], bool],
    feature: Callable[[str, Mapping], float],
) -> tuple[float, str, bool]:
    """Select the first matching termination and sum declared weighted terms."""
    reason = next((node.kind for node in spec.terminations if predicate(node.kind, node.params)),
                  "running")
    score = 0.0
    for node in spec.rewards:
        raw = float(reason == node.kind) if node.kind in _EVENTS else feature(node.kind, node.params)
        score += node.params["weight"] * raw
    return score, reason, reason in {"finish", "goal"}
