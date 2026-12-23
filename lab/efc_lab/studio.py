"""Portable Lab skill packages and Studio's local Arena team sheet."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from functools import cache
from hashlib import sha256
from io import BytesIO
import json
from math import isfinite
import os
from pathlib import Path
import re
import stat
from tempfile import NamedTemporaryFile


SKILL_SCHEMA = "efc.skill/v1"
TEAM_SCHEMA = "efc.team/v1"
WALK_TASK = "t2/walk"
WALK_OBSERVATION_DIM = 77
WALK_ACTION_DIM = 31
POLICY_FILE = "policy.pt2"
MAX_POLICY = 64 * 1024 * 1024
MAX_JSON = 16 * 1024
HASH = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True, slots=True)
class SkillPackage:
    path: Path
    name: str
    sha256: str

    @property
    def policy(self) -> Path:
        return self.path / POLICY_FILE

    @property
    def node_id(self) -> str:
        return f"efc_walk_{self.sha256}"

    def summary(self) -> dict:
        return dict(path=str(self.path), name=self.name, sha256=self.sha256, node=self.node_id,
                    task=WALK_TASK, observation_dim=WALK_OBSERVATION_DIM, action_dim=WALK_ACTION_DIM)


def _directory(path: Path, *, create: bool = False) -> Path:
    if create:
        path.mkdir(exist_ok=True)
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f"Expected a directory (not a symbolic link): {path}")
    return path


def _bytes(path: Path, limit: int) -> bytes:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    before = path.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise ValueError(f"Expected a regular file (not a symbolic link): {path}")
    with os.fdopen(os.open(path, flags), "rb") as source:
        opened = os.fstat(source.fileno())
        if not os.path.samestat(before, opened) or not 0 < opened.st_size <= limit:
            raise ValueError(f"Invalid or oversized file: {path}")
        data = source.read(limit + 1)
        after = os.fstat(source.fileno())
    if (len(data) != opened.st_size or
            (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) !=
            (after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
        raise ValueError(f"File changed while reading: {path}")
    return data


def _unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError(f"Duplicate JSON key: {key}")
        fields[key] = value
    return fields


def _json(path: Path) -> dict:
    value = json.loads(_bytes(path, MAX_JSON), object_pairs_hook=_unique_fields)
    if not isinstance(value, dict):
        raise ValueError(f"Expected a JSON object: {path}")
    return value


def _digest(value) -> bool:
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def _package(path: Path | str) -> tuple[SkillPackage, bytes, dict]:
    directory = _directory(Path(path).expanduser()).resolve()
    meta = _json(directory / "manifest.json")
    name, policy = meta.get("name"), meta.get("policy")
    if (meta.get("schema") != SKILL_SCHEMA or meta.get("task") != WALK_TASK or
            not isinstance(name, str) or not name.strip() or len(name) > 80 or not name.isprintable() or
            not isinstance(policy, dict) or policy.get("file") != POLICY_FILE or
            policy.get("format") != "torch.export" or not _digest(policy.get("sha256"))):
        raise ValueError(f"Expected an EFC Lab t2/walk torch.export skill package: {directory}")
    for key, dim in [("observation", WALK_OBSERVATION_DIM), ("action", WALK_ACTION_DIM)]:
        spec = meta.get(key)
        if not isinstance(spec, dict) or type(spec.get("dim")) is not int or spec["dim"] != dim:
            raise ValueError(f"Expected {key}.dim = {dim} for {WALK_TASK}")
    actor = _bytes(directory / POLICY_FILE, MAX_POLICY)
    if sha256(actor).hexdigest() != policy["sha256"]:
        raise ValueError(f"Policy SHA-256 does not match the manifest: {directory}")
    return SkillPackage(directory, name, policy["sha256"]), actor, meta


def load_skill(path: Path | str) -> SkillPackage:
    """Read the manifest and verify the identity of its local policy file."""
    return _package(path)[0]


def _policy(actor: bytes):
    import torch

    try:
        program = torch.export.load(BytesIO(actor))
        module = program.module()
        _forward(module, torch.zeros(1, WALK_OBSERVATION_DIM, dtype=torch.float32))
        return module
    except Exception as error:
        raise ValueError(f"Invalid t2/walk torch.export policy: {error}") from error


def _forward(module, observation):
    import torch

    with torch.inference_mode():
        output = module(observation)
    if (not isinstance(output, torch.Tensor) or output.shape != (1, WALK_ACTION_DIM) or
            output.dtype != torch.float32 or output.device.type != "cpu" or
            not torch.isfinite(output).all()):
        raise ValueError(f"Expected finite float32 CPU output of shape (1, {WALK_ACTION_DIM})")
    if output.abs().max().item() > 1.000001:
        raise ValueError("Expected residual actions normalized to [-1, 1]")
    return output


@cache
def _node_policy(path: Path, policy_sha256: str):
    skill, actor, _ = _package(path)
    if skill.sha256 != policy_sha256:
        raise ValueError("Imported policy no longer matches this Studio node")
    return _policy(actor)


def predict_json(path: Path, policy_sha256: str, observation_json: str) -> str:
    """Use the pinned Lab actor in a Studio source graph with scalar JSON ports."""
    import torch

    values = json.loads(observation_json)
    if (not isinstance(values, list) or len(values) != WALK_OBSERVATION_DIM or
            any(type(v) not in (float, int) or abs(v) > 3.402823466e38 or not isfinite(v) for v in values)):
        raise ValueError(f"Expected a JSON array of {WALK_OBSERVATION_DIM} finite float32 values")
    sample = torch.tensor([values], dtype=torch.float32)
    return json.dumps(_forward(_node_policy(path, policy_sha256), sample)[0].tolist())


def _write(path: Path, data: bytes, *, replace: bool = False) -> None:
    with NamedTemporaryFile(dir=path.parent, delete=False) as target:
        staged = Path(target.name)
        try:
            target.write(data)
            target.close()
            if replace:
                staged.replace(path)
            else:
                path.hardlink_to(staged)
        finally:
            staged.unlink(missing_ok=True)


def _json_bytes(data: dict) -> bytes:
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _publish(path: Path, data: bytes) -> None:
    try:
        _write(path, data)
    except FileExistsError:
        if _bytes(path, MAX_JSON) != data:
            raise FileExistsError(f"Existing file differs; refusing to overwrite: {path}") from None


def _node_source(skill: SkillPackage) -> bytes:
    return (
        "# Generated by EFC Lab Studio. Imports the policy recorded in the skill package.\n"
        "from pathlib import Path\n"
        "import brain as br\n"
        "from efc_lab.studio import predict_json\n\n\n"
        f"@br.node(role='inference', category='Lab · T2 Walk', label={skill.name!r})\n"
        f"def {skill.node_id}(observation_json: str) -> str:\n"
        f"    \"\"\"Run the trained walk actor on {WALK_OBSERVATION_DIM} inputs; return {WALK_ACTION_DIM} residuals.\"\"\"\n"
        f"    return predict_json(Path(__file__).resolve().parents[1] / 'skills' / '{skill.sha256}',\n"
        f"                        '{skill.sha256}', observation_json)\n"
    ).encode("utf-8")


def _example_source(skill: SkillPackage) -> bytes:
    zeros = json.dumps([0] * WALK_OBSERVATION_DIM, separators=(",", ":"))
    return (
        "# Offline single-frame policy check. Arena supplies live robot observations to this skill.\n"
        "import brain as br\n"
        f"from node.{skill.node_id} import {skill.node_id}\n\n\n"
        "@br.skill_graph\n"
        f"def inspect_walk(observation_json: str = {zeros!r}) -> str:\n"
        f"    return {skill.node_id}(observation_json)\n"
    ).encode("utf-8")


def import_skill(package: Path | str, project: Path | str) -> SkillPackage:
    """Verify and import an actor into skills/, and expose it in Studio's node library."""
    candidate, actor, meta = _package(package)
    project = _directory(Path(project).expanduser()).resolve()
    _policy(actor)
    skills = _directory(project / "skills", create=True)
    nodes = _directory(project / "node", create=True)
    graphs = _directory(project / "graph", create=True)
    destination = skills / candidate.sha256
    try:
        destination.mkdir()
    except FileExistsError:
        installed = load_skill(destination)
        if installed.name != candidate.name or installed.sha256 != candidate.sha256:
            raise ValueError(f"The existing import at {destination} has different metadata") from None
    else:
        try:
            _write(destination / POLICY_FILE, actor)
            _write(destination / "manifest.json", _json_bytes(meta))
        except BaseException:
            for name in (POLICY_FILE, "manifest.json"):
                (destination / name).unlink(missing_ok=True)
            destination.rmdir()
            raise
    installed = SkillPackage(destination, candidate.name, candidate.sha256)
    _publish(nodes / f"{installed.node_id}.py", _node_source(installed))
    # This is an editable blueprint after its first import.
    try:
        _write(graphs / f"{installed.node_id}.py", _example_source(installed))
    except FileExistsError:
        pass
    return installed


def list_skills(project: Path | str) -> list[SkillPackage]:
    project = _directory(Path(project).expanduser()).resolve()
    try:
        directory = _directory(project / "skills")
    except FileNotFoundError:
        return []
    result = []
    for path in sorted(directory.iterdir()):
        if not _digest(path.name):
            continue
        skill = load_skill(path)
        if skill.sha256 != path.name:
            raise ValueError(f"Imported package is in the wrong directory: {path}")
        node = _bytes(_directory(project / "node") / f"{skill.node_id}.py", MAX_JSON)
        if node != _node_source(skill):
            raise ValueError(f"Imported Studio node changed: {skill.node_id}")
        result.append(skill)
    return result


def _team_record(policy_sha256: str) -> dict:
    return {"schema": TEAM_SCHEMA, "players": {"blue_1": {
        "robot": "t2",
        "skills": {"walk": {"package": f"skills/{policy_sha256}", "sha256": policy_sha256}},
    }}}


def write_team(project: Path | str, skill: SkillPackage | str, output: Path | str | None = None) -> Path:
    """Assign one imported walk node to the blue_1 T2 in a portable team sheet."""
    project = _directory(Path(project).expanduser()).resolve()
    digest = skill.sha256 if isinstance(skill, SkillPackage) else skill
    if not _digest(digest) or not any(item.sha256 == digest for item in list_skills(project)):
        raise ValueError("Choose a walk node already imported into this Studio project's node library")
    path = Path(output).expanduser().absolute() if output is not None else project / "team.json"
    if path.parent.resolve() != project or path.suffix != ".json":
        raise ValueError("Save the team sheet as a JSON file at the Studio project root")
    path = project / path.name
    team = _team_record(digest)
    try:
        current = _json(path)
    except FileNotFoundError:
        _write(path, _json_bytes(team))
    else:
        _team_digest(current)  # Preserve any file outside this tool's team-sheet format.
        _write(path, _json_bytes(team), replace=True)
    return path


def _team_digest(team: dict) -> str:
    try:
        digest = team["players"]["blue_1"]["skills"]["walk"]["sha256"]
    except (KeyError, TypeError):
        digest = None
    if not _digest(digest) or team != _team_record(digest):
        raise ValueError("Expected an EFC Studio team sheet with a t2/walk binding for blue_1")
    return digest


def load_team(path: Path | str) -> SkillPackage:
    """Resolve and verify the policy bound to Arena's blue_1 slot."""
    path = Path(path).expanduser()
    digest = _team_digest(_json(path))
    package = load_skill(_directory(path.parent.resolve() / "skills") / digest)
    if package.sha256 != digest:
        raise ValueError("Team and imported policy SHA-256 do not match")
    return package


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    install = commands.add_parser("import")
    install.add_argument("package", type=Path)
    install.add_argument("project", type=Path)
    catalog = commands.add_parser("list")
    catalog.add_argument("project", type=Path)
    team = commands.add_parser("team")
    team.add_argument("project", type=Path)
    team.add_argument("sha256")
    team.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "import":
            item = import_skill(args.package, args.project)
            result = {**item.summary(), "graph": str(item.path.parents[1] / "graph" / f"{item.node_id}.py")}
        elif args.command == "list":
            result = [skill.summary() for skill in list_skills(args.project)]
        else:
            result = {"team": str(write_team(args.project, args.sha256, args.output))}
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
