from hashlib import sha256
import json

import pytest

from efc_lab import academy, cli
from efc_lab.academy import _exclusive, run_action


def local_workspace(tmp_path):
    arena = tmp_path / "arena"
    (arena / "workbench").mkdir(parents=True)
    (arena / "workbench" / "app.py").touch()
    starter = tmp_path / "Walk-Starter"
    (starter / "tasks").mkdir(parents=True)
    (starter / "efc.yaml").write_text("version: 1\nname: Walk Starter\n")
    return arena, starter


def test_workspace_lock_excludes_another_academy_instance(tmp_path):
    with _exclusive(tmp_path):
        with pytest.raises(RuntimeError, match="Another Academy operation"):
            with _exclusive(tmp_path):
                pytest.fail("Second Academy operation acquired the lock")
    with _exclusive(tmp_path):
        assert (tmp_path / ".workspace.lock").is_file()


def test_recipe_rejects_linked_task_and_unsafe_run_id(tmp_path, monkeypatch):
    monkeypatch.delenv("EFC_ARENA_ROOT", raising=False)
    arena, starter = local_workspace(tmp_path)
    task = tmp_path / "external.py"
    task.write_text("raise AssertionError('Do not execute this task')")
    (starter / "tasks" / "walk.py").symlink_to(task)
    with pytest.raises(ValueError, match="Expected a local file"):
        run_action(arena, "train")
    with pytest.raises(ValueError, match="Invalid Academy run ID"):
        run_action(arena, "tryout", "../walk-01")


def test_pending_recipe_cannot_change_the_template_team(tmp_path, monkeypatch):
    monkeypatch.delenv("EFC_ARENA_ROOT", raising=False)
    arena, starter = local_workspace(tmp_path)
    template = starter / "team.json"
    initial = b'{"local_setup":"keep"}\n'
    template.write_bytes(initial)
    run_id = "academy-20261221T162152755548Z-0f04b06c"
    receipt = starter / "runs" / "academy" / run_id
    (receipt / "training").mkdir(parents=True)
    (receipt / "status.json").write_text(json.dumps({"id": run_id, "evaluation": None}))
    with pytest.raises(ValueError, match="Evaluate"):
        run_action(arena, "adopt", run_id)
    assert not (receipt / "team").exists()
    assert template.read_bytes() == initial


@pytest.mark.parametrize("legacy_partial", [False, True])
def test_adopt_retries_without_overwriting_a_published_team(tmp_path, monkeypatch, legacy_partial):
    arena, starter = local_workspace(tmp_path)
    run_id = "academy-20261221T162152755548Z-0f04b06c"
    receipt = starter / "runs" / "academy" / run_id
    (receipt / "training").mkdir(parents=True)
    (receipt / "status.json").write_text(json.dumps({
        "id": run_id, "evaluation": {}, "adoption": None,
    }))
    project = receipt / "team"
    if legacy_partial:
        project.mkdir()
        (project / "efc.yaml").write_text("# legacy partial project\n")
    policy = b"exported policy"
    digest = sha256(policy).hexdigest()
    attempts = []

    def export(args):
        assert args.command == "export"
        assert args.project.parent.parent == receipt
        attempts.append(args.project)
        if len(attempts) == 1:
            raise KeyboardInterrupt
        package = args.project / "skills" / digest
        package.mkdir(parents=True)
        (package / "manifest.json").write_text(json.dumps({
            "schema": "efc.skill/v1", "task": "t2/walk", "name": "AcademyWalk",
            "policy": {"format": "torch.export", "file": "policy.pt2", "sha256": digest},
            "observation": {"dim": 77}, "action": {"dim": 31},
        }))
        (package / "policy.pt2").write_bytes(policy)
        (args.project / "team.json").write_text(json.dumps({
            "schema": "efc.team/v1", "players": {"blue_1": {
                "robot": "t2", "skills": {"walk": {"package": f"skills/{digest}", "sha256": digest}},
            }},
        }))

    def interrupted_write(*_):
        raise KeyboardInterrupt

    monkeypatch.setattr(cli, "run", export)
    with pytest.raises(KeyboardInterrupt):
        run_action(arena, "adopt", run_id)
    assert project.exists() == legacy_partial
    assert not list(receipt.glob(".adopting-*"))
    with monkeypatch.context() as patch:
        patch.setattr(academy, "_write_json", interrupted_write)
        with pytest.raises(KeyboardInterrupt):
            run_action(arena, "adopt", run_id)
    assert json.loads((receipt / "status.json").read_text())["adoption"] is None
    assert (project / "team.json").is_file()
    (project / "edits.txt").write_text("keep my edits")
    result = run_action(arena, "adopt", run_id)
    assert result["adoption"] == {
        "team": str(project / "team.json"), "skill_name": "AcademyWalk", "policy_sha256": digest,
    }
    assert json.loads((receipt / "status.json").read_text()) == result
    assert run_action(arena, "adopt", run_id) == result
    assert len(attempts) == 2
    assert (project / "edits.txt").read_text() == "keep my edits"
    if legacy_partial:
        [backup] = receipt.glob(".team-incomplete-*")
        assert (backup / "efc.yaml").read_text() == "# legacy partial project\n"
