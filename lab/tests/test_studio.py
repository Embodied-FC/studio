from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
import torch

from efc_lab.studio import import_skill, list_skills, load_skill, load_team, predict_json, write_team
from efc_lab.walk import WALK_ACTION_DIM, WALK_OBS_DIM


class Actor(torch.nn.Module):
    def forward(self, obs):
        return (obs[:, :WALK_ACTION_DIM] * 0.2 + 0.3).clamp(-1, 1)


def pack(path, actor, name="PowerWalk"):
    path.mkdir()
    policy = path / "policy.pt2"
    torch.export.save(torch.export.export(actor, (torch.zeros(1, WALK_OBS_DIM),)), policy)
    write_manifest(path, name)
    return path


def write_manifest(path, name="PowerWalk"):
    digest = sha256((path / "policy.pt2").read_bytes()).hexdigest()
    manifest = {
        "schema": "efc.skill/v1",
        "name": name,
        "task": "t2/walk",
        "policy": {"format": "torch.export", "file": "policy.pt2", "sha256": digest},
        "observation": {"dim": WALK_OBS_DIM},
        "action": {"dim": WALK_ACTION_DIM},
    }
    (path / "manifest.json").write_text(json.dumps(manifest), encoding="utf8")


@pytest.fixture
def package(tmp_path):
    return pack(tmp_path / "exported", Actor())


def test_import_and_team_share_the_portable_actor(package, tmp_path):
    project = tmp_path / "Project With Space"
    project.mkdir()
    assert list_skills(project) == []
    imported = import_skill(package, project)
    team = write_team(project, imported)
    moved = project.rename(tmp_path / "Moved")
    shutil.rmtree(package)
    skill = load_team(moved / team.name)
    assert list_skills(moved) == [skill]
    assert skill.policy.parent == moved / "skills" / imported.sha256
    assert skill.name == "PowerWalk"

    test_obs = torch.linspace(-1, 2, WALK_OBS_DIM)
    observed = predict_json(skill.path, skill.sha256, json.dumps(test_obs.tolist()))
    torch.testing.assert_close(torch.tensor(json.loads(observed)), Actor()(test_obs[None])[0])
    with pytest.raises(ValueError, match="finite float32"):
        predict_json(skill.path, skill.sha256, json.dumps([False] * WALK_OBS_DIM))
    with pytest.raises(ValueError, match="no longer matches"):
        predict_json(skill.path, "0" * 64, json.dumps(test_obs.tolist()))


def test_reject_bad_artifact_and_preserve_existing_content(package, tmp_path):
    project = tmp_path / "studio"
    project.mkdir()
    skill = import_skill(package, project)
    example = project / "graph" / f"{skill.node_id}.py"
    example.write_text("# local blueprint edits\n", encoding="utf8")
    assert import_skill(package, project) == skill
    assert example.read_text(encoding="utf8") == "# local blueprint edits\n"

    unrelated = project / "other.json"
    unrelated.write_text('{"my_data":42}', encoding="utf8")
    with pytest.raises(ValueError, match="EFC Studio team"):
        write_team(project, skill, unrelated)
    assert unrelated.read_text(encoding="utf8") == '{"my_data":42}'

    team = write_team(project, skill)
    bad = json.loads(team.read_text())
    bad["players"]["blue_1"]["skills"]["walk"]["package"] = "../exported"
    team.write_text(json.dumps(bad))
    with pytest.raises(ValueError, match="EFC Studio team"):
        load_team(team)
    (skill.path / "policy.pt2").write_bytes(b"altered actor")
    with pytest.raises(ValueError, match="does not match the manifest"):
        load_skill(skill.path)

    (package / "policy.pt2").write_bytes(b"altered actor")
    write_manifest(package)
    with pytest.raises(ValueError, match="Invalid t2/walk torch.export policy"):
        import_skill(package, project)


def test_studio_catalog_inserts_and_runs_the_imported_node(package, tmp_path):
    studio = Path(__file__).resolve().parents[2]
    if not (studio / "brain/source.py").is_file():
        pytest.skip("EFC Studio source checkout not available")
    project = tmp_path / "studio_workspace"
    project.mkdir()
    skill = import_skill(package, project)
    sketch = project / "graph" / "sketch.py"
    sketch.write_text(
        "import brain as br\n\n"
        "@br.skill_graph\n"
        "def sketch(observation_json: str) -> str:\n"
        "    return observation_json\n",
        encoding="utf8",
    )
    test_obs = torch.linspace(-1, 2, WALK_OBS_DIM)
    script = """
import json, subprocess, sys
from pathlib import Path
import brain as br
from brain.source import edit_source, inspect_source

sketch, node, inputs, package_example = Path(sys.argv[1]), sys.argv[2], sys.argv[3], Path(sys.argv[4])
binding = f'node.{node}'
node_bytes = (sketch.parents[1] / 'node' / f'{node}.py').read_bytes()
catalog = {binding: node_bytes.decode()}
before = sketch.read_text()
project = inspect_source(before, project_nodes=catalog)
definition = next(item for item in project['catalog'] if item['id'] == node)
assert definition['shared'] and definition['role'] == 'inference' and definition['label'] == 'PowerWalk'
site = next(item for item in project['graphs'][0]['nodes'] if item['kind'] == 'Return')
assert node in site['placement']['targets']
after = edit_source(before, {'op': 'place', 'graph': 'sketch', 'node': site['id'], 'target': node,
   'args': {'observation_json': {'variable': 'observation_json'}}, 'port': 'value'}, project_nodes=catalog)
assert f'from node.{node} import {node}' in after
sketch.write_text(after)

for file, name in [(sketch, 'sketch'), (package_example, 'inspect_walk')]:
    source = file.read_bytes()
    projection = inspect_source(source.decode(), project_nodes=catalog)
    assert not projection['diagnostics'], projection['diagnostics']
    assert any(item['label'] == 'PowerWalk' for item in projection['graphs'][0]['nodes'])
    digest = br.trace_record(source, [], None, bindings={binding: node_bytes})['sourceHash']
    output = subprocess.check_output([sys.executable, '-I', 'adapters/runtime/graph.py',
      '--source', str(file), '--graph', name, '--hash', digest, '--inputs', inputs], text=True)
    print(json.loads(output)['result'])
"""
    output = subprocess.check_output([
        sys.executable, "-c", script, str(sketch), skill.node_id,
        json.dumps({"observation_json": json.dumps(test_obs.tolist())}),
        str(project / "graph" / f"{skill.node_id}.py"),
    ], cwd=studio, text=True)
    for entry in output.splitlines():
        torch.testing.assert_close(torch.tensor(json.loads(entry)), Actor()(test_obs[None])[0])
